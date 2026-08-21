/**
 * Normalizes an Instagram profile handle or URL to its canonical form (lowercase, alphanumeric + dots/underscores, no @ symbol, no URL components).
 */
export function normalizeInstagramHandle(input: string): string {
  if (!input) return '';
  
  let handle = input.trim().toLowerCase();
  
  // 1. Check if it's a URL
  if (handle.includes('instagram.com/')) {
    try {
      // Ensure protocol is present so URL parser does not throw
      if (!handle.startsWith('http://') && !handle.startsWith('https://')) {
        handle = 'https://' + handle;
      }
      const url = new URL(handle);
      const pathSegments = url.pathname.split('/').filter(Boolean);
      if (pathSegments.length > 0) {
        handle = pathSegments[0];
      }
    } catch (err) {
      // Fallback manual string split if URL parsing fails
      const parts = handle.split('instagram.com/');
      if (parts.length > 1) {
        handle = parts[1].split('/')[0].split('?')[0];
      }
    }
  }
  
  // 2. Strip any query parameters or trailing/leading slashes
  handle = handle.split('?')[0].replace(/\/+$/, '').trim();
  
  // 3. Remove leading @ symbol if present
  if (handle.startsWith('@')) {
    handle = handle.substring(1);
  }
  
  // 4. Retain only valid characters (alphanumeric, dot, underscore) as allowed by Instagram rules
  handle = handle.replace(/[^a-zA-Z0-9._]/g, '');
  
  return handle;
}
