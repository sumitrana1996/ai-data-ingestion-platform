import { OrganizationSwitcher, UserButton } from '@clerk/nextjs';
import { auth } from '@clerk/nextjs/server';
import { Dashboard } from '@/components/dashboard';
import { Landing } from '@/components/landing';

export default async function Home() {
  const { userId, orgId } = await auth();
  if (!userId) return <Landing />;
  if (orgId) return <Dashboard />;
  return (
    <div className="center">
      <div className="card" style={{ maxWidth: 460 }}>
        <div className="account"><OrganizationSwitcher hidePersonal /><UserButton /></div>
        <p>Create or select an organization above to get started. Your data is scoped to the organization.</p>
      </div>
    </div>
  );
}
