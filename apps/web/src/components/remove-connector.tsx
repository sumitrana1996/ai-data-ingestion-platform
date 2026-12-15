'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { post } from '@/lib/api';
import { type ConnectedSource, removeConnectorCopy } from '@/lib/connections';

type Run = (fn: () => Promise<unknown>) => Promise<void>;

/**
 * "Remove connector": asks first, and lets the user choose between keeping the documents already indexed or
 * deleting them along with the source. The API revokes the provider's access as far as the provider allows.
 */
export function RemoveConnector({ source, busy, run, label = 'Remove', className = 'link bad' }: {
  source: Pick<ConnectedSource, 'id' | 'name' | 'connection'>;
  busy: boolean;
  run: Run;
  label?: string;
  className?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [deleteData, setDeleteData] = useState(false);
  const name = useId();
  const copy = removeConnectorCopy(source, deleteData);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  function close() {
    setOpen(false);
    setDeleteData(false);
  }

  return (
    <>
      <button className={className} disabled={busy} onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={`${label} ${source.name}`}>{label}</button>
      <dialog ref={dialog} className="rm-dialog" aria-labelledby={`${name}-t`} onClose={() => setOpen(false)} onCancel={close}>
        <h3 id={`${name}-t`}>{copy.title}</h3>
        <p>{copy.body}</p>
        <fieldset className="rm-choice">
          <legend>What should happen to its indexed documents?</legend>
          <label><input type="radio" name={name} checked={!deleteData} onChange={() => setDeleteData(false)} /> Keep them searchable</label>
          <label><input type="radio" name={name} checked={deleteData} onChange={() => setDeleteData(true)} /> Delete them too</label>
        </fieldset>
        <div className="row rm-actions">
          <button onClick={close} autoFocus>Cancel</button>
          <button
            className="danger"
            disabled={busy}
            onClick={() => {
              void run(() => post(`/v1/sources/${source.id}/disconnect`, { delete_data: deleteData }));
              close();
            }}
          >
            {copy.confirm}
          </button>
        </div>
      </dialog>
    </>
  );
}
