import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="center">
      <div className="card" style={{ maxWidth: 420, textAlign: 'center' }}>
        <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>Page not found</h1>
        <p>The page you are looking for does not exist.</p>
        <Link href="/">Back to home</Link>
      </div>
    </div>
  );
}
