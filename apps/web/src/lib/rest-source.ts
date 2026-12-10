export const emptyRestForm = {
  name: '', url: '', items_path: '', id_field: 'id', text_fields: '', title_field: '',
  pagination: 'none', page_size: '', next_cursor_path: '', auth: 'none', token: '', header_name: '',
};

/** Builds the API request body for a REST source from the form fields. */
export function buildRestSource(projectId: string, f: typeof emptyRestForm) {
  const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
  const pagination =
    f.pagination === 'page'
      ? { type: 'page', ...(f.page_size ? { size_param: 'per_page', size: Number(f.page_size) } : {}) }
      : f.pagination === 'cursor'
        ? { type: 'cursor', next_cursor_path: f.next_cursor_path.trim() }
        : { type: 'none' };
  const credential =
    f.auth === 'bearer'
      ? { type: 'bearer', token: f.token }
      : f.auth === 'header'
        ? { type: 'header', name: f.header_name.trim(), value: f.token }
        : undefined;
  return {
    type: 'rest',
    project_id: projectId,
    name: f.name,
    config: {
      url: f.url.trim(),
      items_path: f.items_path.trim(),
      id_field: f.id_field.trim(),
      text_fields: list(f.text_fields),
      ...(f.title_field.trim() ? { title_field: f.title_field.trim() } : {}),
      pagination,
    },
    ...(credential ? { credential } : {}),
    schedule_minutes: 1440,
  };
}
