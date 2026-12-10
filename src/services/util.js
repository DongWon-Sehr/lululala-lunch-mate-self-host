// Same shape as legacy Util.response.
export const response = (success, data, message) => ({
  success,
  data,
  message: message || (success ? 'Success' : 'Error'),
});
export const ok = (data, message) => response(true, data, message);
export const fail = (message, data = null) => response(false, data, message);
// Legacy services threw Error(msg) and returned e.toString().
export const thrown = (message) => fail(`Error: ${message}`);

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const normEmail = (e) => String(e ?? '').trim().toLowerCase();
