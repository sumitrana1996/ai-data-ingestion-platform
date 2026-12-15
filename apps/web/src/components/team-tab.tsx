'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

interface Member {
  user_id: string;
  email: string | null;
  name: string | null;
  role: string;
  joined_at: string;
}

export function TeamTab() {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ data: Member[] }>('/v1/members').then((r) => setMembers(r.data), (e: Error) => setError(e.message));
  }, []);

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Team</h3>
      <p className="muted">
        Invite people, change roles and remove members from the organization menu at the top of the page (Manage). Admins can change everything; members can search, read memory and see which sources exist and how healthy they are.
        People appear here after their first sign-in.
      </p>
      {error && <p className="bad" role="alert">{error}</p>}
      {members && (
        <table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>First seen</th></tr></thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.user_id}>
                <td>{m.name ?? '—'}</td>
                <td className="muted">{m.email ?? '—'}</td>
                <td><span className="badge">{m.role}</span></td>
                <td className="muted">{new Date(m.joined_at).toLocaleDateString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
