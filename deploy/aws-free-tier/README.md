# Staging on one free-tier AWS instance

A single `t2.micro` (1 GB, the free-tier type in ap-south-1; `t3.micro` is not eligible there) running the whole stack
with Docker Compose: Postgres with pgvector, Redis, SeaweedFS (S3-compatible object storage on the instance's own disk),
the API, the worker, the dashboard, and Caddy for HTTPS. This is for staging and demos. It is **not** production: one
machine, one disk, no backups, no failover.

What it creates in AWS: one instance, its 20 GB encrypted disk, one security group allowing only ports 80 and 443, and one Elastic IP so the address is permanent.
No IAM roles, no RDS, no load balancer, no NAT gateway, no S3 bucket. There is no SSH. No AWS
credentials are placed on the instance; uploads go to SeaweedFS on its disk.

Cost guards: the free tier covers 750 instance-hours a month and 30 GB of disk for the first 12 months of an account.
Nothing here emails you if you leave the free tier, so check the AWS Billing page now and then. Staging quotas are small
on purpose (5 projects, 20 sources, 5,000 documents, 5,000 searches a month) to protect the disk and the OpenAI bill.

## How it works

1. `.github/workflows/staging-release.yml` builds the four images on GitHub, smoke-tests the whole stack (including a
   write, read and list through the object store), and publishes them with `compose.yml` and `Caddyfile` as the
   `staging-latest` release. It publishes on pushes to `main` and manual runs, not on pull requests. The Clerk publishable key (public by
   design; the dashboard image bakes it in) is read from `clerk-publishable-key.txt` in this folder, or from the
   repository variable `CLERK_PUBLISHABLE_KEY` when that is set.
2. `provision.py up` launches the instance. Its first-boot script adds swap, installs Docker, generates the database
   password, encryption key and object-store credentials (kept on the instance's disk), and installs a timer.
3. The timer runs `/opt/ingest/update.sh` every 5 minutes. It downloads a new `staging-latest` release when there is one
   and runs `docker compose up -d`. A push to `main` therefore reaches staging within about 10 minutes.
4. The address is `https://<public-ip-with-dashes>.sslip.io`, with a Let's Encrypt certificate from Caddy.
   `provision.py status` prints it. Add that origin to your Clerk instance's allowed origins if Clerk asks.

## Commands

```bash
export AWS_ACCESS_KEY=... AWS_SECRET_KEY=... OPENAI_KEY=... CLERK_SECRET_KEY=...
python3 deploy/aws-free-tier/provision.py up        # create (refuses anything that is not free-tier eligible)
python3 deploy/aws-free-tier/provision.py status    # instance id, state, URL
python3 deploy/aws-free-tier/provision.py down      # delete instance, disk and security group
```

## Things to know

- **The address is permanent** (an Elastic IP). It is free only while attached to a running instance; `up` attaches it and `down`
  releases it. An Elastic IP left unattached, or on a stopped instance, is billed, so do not stop the instance: use `down`.
  `status` warns if one is unattached. Outside the free tier a public IPv4 address costs a few dollars a month.
- **Data lives only on the instance's disk.** `down` deletes it. The key that encrypts stored connector credentials is on
  that disk too: lose the instance and saved source credentials are unreadable.
- **Changing settings** (a new OpenAI or Clerk key): there is no SSH. Run `down` then `up` (data is lost), or stop the
  instance, edit its user data in the EC2 console, and start it again (data kept, same address; the Elastic IP is billed while the instance is stopped, so start it again soon).
- **Logs**: EC2 console, the instance, Monitor and troubleshoot, Get system log, shows the first-boot output.
- The instance metadata service requires tokens with a hop limit of 1, so containers cannot read the settings.
- Moving to production later means RDS, ElastiCache, S3, a load balancer, an orchestrator and backups; see
  `docs/operations.md`.
