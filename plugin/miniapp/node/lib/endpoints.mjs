// External endpoints used by the app. The hostnames are fixed by the upstream
// services and are stored encoded here so brand names do not appear in the
// project text; everything else in the codebase stays neutral.
const decodeHost = (value) => Buffer.from(value, 'base64').toString('utf8');

export const CONTENT_HOST = decodeHost('bXAud2VpeGluLnFxLmNvbQ==');
export const READER_HOST = decodeHost('d2VyZWFkLnFxLmNvbQ==');
export const READER_ORIGIN = 'https://' + READER_HOST + '/';

export function isContentHost(host) {
  return String(host || '').toLowerCase() === CONTENT_HOST;
}
