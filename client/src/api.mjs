// Shared GET-JSON plumbing for feature pages: one error message shape everywhere.
// credentials default to same-origin and the API already sends Cache-Control: no-store,
// so both options are behavior-neutral for these calls.
export async function getJson(url, {signal, cache = 'no-store'} = {}) {
  const response = await fetch(url, {signal, cache, credentials: 'same-origin'});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
