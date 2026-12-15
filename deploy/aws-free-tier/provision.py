#!/usr/bin/env python3
"""Creates, inspects or removes the free-tier staging instance. Usage: provision.py up | status | down

Reads from the environment (never printed): AWS_ACCESS_KEY + AWS_SECRET_KEY (or the standard AWS_ACCESS_KEY_ID +
AWS_SECRET_ACCESS_KEY), OPENAI_KEY (or OPENAI_API_KEY), CLERK_SECRET_KEY. Optional: AWS_REGION (default ap-south-1), and GOOGLE/NOTION/SLACK/GITHUB_OAUTH_CLIENT_ID and _SECRET.
Creates one t2.micro with a 20 GB disk, one security group (ports 80 and 443 only) and one Elastic IP, so the address
survives stop/start. The Elastic IP is free only while it is attached to a running instance, so `up` attaches it at once
and `down` always releases it. Nothing else.
"""
import os
import pathlib
import sys
import time

import boto3
from botocore.exceptions import ClientError

HERE = pathlib.Path(__file__).parent
REGION = os.environ.get('AWS_REGION', 'ap-south-1')
TAG = {'Key': 'Project', 'Value': 'ingest-staging'}
SG_NAME = 'ingest-staging'
INSTANCE_TYPE = 't2.micro'  # the free-tier type in ap-south-1; t3.micro is not eligible there
DISK_GB = 20
REPO = os.environ.get('GITHUB_REPO', 'sumitrana1996/ai-data-ingestion-platform')


def session():
    key = os.environ.get('AWS_ACCESS_KEY') or os.environ['AWS_ACCESS_KEY_ID']
    secret = os.environ.get('AWS_SECRET_KEY') or os.environ['AWS_SECRET_ACCESS_KEY']
    return boto3.Session(aws_access_key_id=key, aws_secret_access_key=secret, region_name=REGION)


def instances(ec2):
    res = ec2.describe_instances(Filters=[{'Name': 'tag:Project', 'Values': ['ingest-staging']}, {'Name': 'instance-state-name', 'Values': ['pending', 'running', 'stopping', 'stopped']}])
    return [i for r in res['Reservations'] for i in r['Instances']]


def addresses(ec2):
    return ec2.describe_addresses(Filters=[{'Name': 'tag:Project', 'Values': ['ingest-staging']}])['Addresses']


def ensure_eip(ec2, instance_id):
    """Attaches the staging Elastic IP to the instance (allocating it once). Never leaves one unattached."""
    ec2.get_waiter('instance_running').wait(InstanceIds=[instance_id])
    found = addresses(ec2)
    if found:
        addr = found[0]
    else:
        alloc = ec2.allocate_address(Domain='vpc', TagSpecifications=[{'ResourceType': 'elastic-ip', 'Tags': [TAG, {'Key': 'Name', 'Value': 'ingest-staging'}]}])
        addr = {'AllocationId': alloc['AllocationId'], 'PublicIp': alloc['PublicIp']}
    try:
        ec2.associate_address(AllocationId=addr['AllocationId'], InstanceId=instance_id, AllowReassociation=True)
    except ClientError:
        ec2.release_address(AllocationId=addr['AllocationId'])  # do not leave an unattached (billable) address behind
        raise
    print('Elastic IP', addr['PublicIp'], 'attached to', instance_id)
    return addr['PublicIp']


def render_user_data(env_values):
    tpl = (HERE / 'user-data.sh.tpl').read_text()
    body = '\n'.join(f'{k}={v}' for k, v in env_values.items())
    return tpl.replace('__INSTANCE_ENV__', body).replace('__UPDATE_SH__', (HERE / 'update.sh').read_text())


def up():
    ec2 = session().client('ec2')
    existing = instances(ec2)
    if existing:
        print('Already exists:', existing[0]['InstanceId'], existing[0]['State']['Name'])
        if existing[0]['State']['Name'] in ('pending', 'running'):
            ensure_eip(ec2, existing[0]['InstanceId'])
        return
    info = ec2.describe_instance_types(InstanceTypes=[INSTANCE_TYPE])['InstanceTypes'][0]
    if not info.get('FreeTierEligible'):
        sys.exit(f'{INSTANCE_TYPE} is not free-tier eligible in {REGION}; refusing to create it.')
    openai = os.environ.get('OPENAI_API_KEY') or os.environ.get('OPENAI_KEY')
    clerk = os.environ.get('CLERK_SECRET_KEY')
    if not openai or not clerk:
        sys.exit('OPENAI_KEY and CLERK_SECRET_KEY must be set.')

    vpc = ec2.describe_vpcs(Filters=[{'Name': 'isDefault', 'Values': ['true']}])['Vpcs'][0]['VpcId']
    groups = ec2.describe_security_groups(Filters=[{'Name': 'group-name', 'Values': [SG_NAME]}, {'Name': 'vpc-id', 'Values': [vpc]}])['SecurityGroups']
    if groups:
        sg = groups[0]['GroupId']
    else:
        sg = ec2.create_security_group(GroupName=SG_NAME, Description='ingest staging: web only', VpcId=vpc, TagSpecifications=[{'ResourceType': 'security-group', 'Tags': [TAG]}])['GroupId']
        ec2.authorize_security_group_ingress(GroupId=sg, IpPermissions=[
            {'IpProtocol': 'tcp', 'FromPort': p, 'ToPort': p, 'IpRanges': [{'CidrIp': '0.0.0.0/0'}]} for p in (80, 443)
        ])
    imgs = ec2.describe_images(Owners=['amazon'], Filters=[{'Name': 'name', 'Values': ['al2023-ami-2023*-x86_64']}, {'Name': 'state', 'Values': ['available']}])['Images']
    ami = sorted(imgs, key=lambda i: i['CreationDate'])[-1]['ImageId']

    user_data = render_user_data({
        'GITHUB_REPO': REPO,
        'OPENAI_API_KEY': openai,
        'CLERK_SECRET_KEY': clerk,
        # Optional OAuth connector credentials; a provider shows Connect only when both of its values are set.
        **{k: os.environ[k] for k in (f'{n}_OAUTH_CLIENT_{s}' for n in ('GOOGLE', 'NOTION', 'SLACK', 'GITHUB') for s in ('ID', 'SECRET')) if os.environ.get(k)},
    })
    run = ec2.run_instances(
        ImageId=ami, InstanceType=INSTANCE_TYPE, MinCount=1, MaxCount=1, SecurityGroupIds=[sg], UserData=user_data,
        BlockDeviceMappings=[{'DeviceName': '/dev/xvda', 'Ebs': {'VolumeSize': DISK_GB, 'VolumeType': 'gp3', 'DeleteOnTermination': True, 'Encrypted': True}}],
        MetadataOptions={'HttpTokens': 'required', 'HttpPutResponseHopLimit': 1, 'HttpEndpoint': 'enabled'},
        TagSpecifications=[{'ResourceType': t, 'Tags': [TAG, {'Key': 'Name', 'Value': 'ingest-staging'}]} for t in ('instance', 'volume')],
    )
    print('Launched', run['Instances'][0]['InstanceId'], 'with', INSTANCE_TYPE, 'in', REGION)
    ip = ensure_eip(ec2, run['Instances'][0]['InstanceId'])
    print('Address: https://' + ip.replace('.', '-') + '.sslip.io')


def status():
    ec2 = session().client('ec2')
    found = instances(ec2)
    if not found:
        print('No staging instance.')
    for a in addresses(ec2):
        if not a.get('InstanceId'):
            print('WARNING: Elastic IP', a['PublicIp'], 'is not attached and is billed; run `down` to release it.')
    for i in found:
        ip = i.get('PublicIpAddress')
        url = f"https://{ip.replace('.', '-')}.sslip.io" if ip else '(no public address yet)'
        print(i['InstanceId'], i['InstanceType'], i['State']['Name'], url)


def down():
    ec2 = session().client('ec2')
    found = instances(ec2)
    if found:
        ids = [i['InstanceId'] for i in found]
        ec2.terminate_instances(InstanceIds=ids)
        print('Terminating', ids)
        ec2.get_waiter('instance_terminated').wait(InstanceIds=ids)
    for a in addresses(ec2):
        ec2.release_address(AllocationId=a['AllocationId'])
        print('Released Elastic IP', a['PublicIp'])
    for g in ec2.describe_security_groups(Filters=[{'Name': 'group-name', 'Values': [SG_NAME]}])['SecurityGroups']:
        for _ in range(10):
            try:
                ec2.delete_security_group(GroupId=g['GroupId'])
                print('Deleted security group', g['GroupId'])
                break
            except ClientError:
                time.sleep(5)
    print('Done. The instance, its disk, its Elastic IP and its security group are gone.')


if __name__ == '__main__':
    {'up': up, 'status': status, 'down': down}.get(sys.argv[1] if len(sys.argv) > 1 else '', lambda: sys.exit(__doc__))()
