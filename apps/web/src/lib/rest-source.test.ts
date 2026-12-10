import { describe, expect, it } from 'vitest';
import { buildRestSource } from './rest-source';

const base = {
  name: 'Help', url: ' https://api.example.com/a ', items_path: 'data', id_field: 'id', text_fields: 'title, body ,',
  title_field: '', pagination: 'none', page_size: '', next_cursor_path: '', auth: 'none', token: '', header_name: '',
};

describe('buildRestSource', () => {
  it('trims input and omits optional parts', () => {
    const body = buildRestSource('p1', base);
    expect(body.config).toEqual({ url: 'https://api.example.com/a', items_path: 'data', id_field: 'id', text_fields: ['title', 'body'], pagination: { type: 'none' } });
    expect(body).not.toHaveProperty('credential');
    expect(body.project_id).toBe('p1');
  });
  it('builds page pagination with a size', () => {
    expect(buildRestSource('p', { ...base, pagination: 'page', page_size: '50' }).config.pagination).toEqual({ type: 'page', size_param: 'per_page', size: 50 });
  });
  it('builds cursor pagination', () => {
    expect(buildRestSource('p', { ...base, pagination: 'cursor', next_cursor_path: 'meta.next' }).config.pagination).toEqual({ type: 'cursor', next_cursor_path: 'meta.next' });
  });
  it('builds bearer and header credentials', () => {
    expect(buildRestSource('p', { ...base, auth: 'bearer', token: 't' }).credential).toEqual({ type: 'bearer', token: 't' });
    expect(buildRestSource('p', { ...base, auth: 'header', token: 'v', header_name: ' X-Key ' }).credential).toEqual({ type: 'header', name: 'X-Key', value: 'v' });
  });
});
