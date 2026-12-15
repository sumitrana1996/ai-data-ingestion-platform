import Link from 'next/link';
import { PRODUCT_NAME, PRODUCT_TAGLINE } from '@/lib/brand';

export function Landing() {
  return (
    <main className="center">
      <div style={{ maxWidth: 640, textAlign: 'center' }}>
        <h1 style={{ fontSize: 30, margin: '0 0 8px' }}>{PRODUCT_NAME}</h1>
        <p style={{ fontSize: 16, color: 'var(--muted)', margin: '0 0 20px' }}>{PRODUCT_TAGLINE}.</p>
        <div className="grid2" style={{ textAlign: 'left' }}>
          <div className="card">
            <h3>Document search chat</h3>
            <p>Connect files, databases and apps like Notion, Slack and Google Drive, then ask questions and get answers with sources.</p>
          </div>
          <div className="card">
            <h3>Shared agent memory</h3>
            <p>Your AI agents read and write one organization-wide memory over MCP, so context follows them from tool to tool.</p>
          </div>
        </div>
        <p style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 16 }}>
          <Link href="/sign-in" className="btn">Sign in</Link>
          <Link href="/sign-up" className="btn">Sign up</Link>
        </p>
      </div>
    </main>
  );
}
