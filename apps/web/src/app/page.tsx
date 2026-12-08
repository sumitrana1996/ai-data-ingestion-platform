import { OrganizationSwitcher, UserButton } from '@clerk/nextjs';
import { auth } from '@clerk/nextjs/server';
import { Dashboard } from '@/components/dashboard';

export default async function Home() {
  const { orgId } = await auth();
  return (
    <>
      <header>
        <h1>Data Ingestion</h1>
        <OrganizationSwitcher hidePersonal />
        <UserButton />
      </header>
      <main>
        {orgId ? (
          <Dashboard />
        ) : (
          <div className="card">
            <p>Create or select an organization above to get started. Your data is scoped to the organization.</p>
          </div>
        )}
      </main>
    </>
  );
}
