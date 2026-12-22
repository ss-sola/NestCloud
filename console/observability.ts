import { fetchControlPlane } from './control-plane-auth.js';
import { elementById } from './utils.js';

let probeVersion = 0;
let pendingProbeLogin: Promise<boolean> | undefined;

/** 独立令牌只用于验证会话，后续调用（含 NDJSON 重连）沿用同源 Cookie。 */
export async function fetchObservability(path: string, init?: RequestInit): Promise<Response> {
  const requestedVersion = probeVersion;
  const response = await fetchControlPlane(path, init);
  if (response.status !== 403 || response.headers.get('X-Probe-Authorization') !== 'required') {
    return response;
  }
  init?.signal?.throwIfAborted();
  if (requestedVersion === probeVersion) {
    pendingProbeLogin ??= requestProbeAccess()
      .then((success) => {
        if (success) probeVersion++;
        return success;
      })
      .finally(() => {
        pendingProbeLogin = undefined;
      });
    if (!(await pendingProbeLogin)) return response;
  }
  init?.signal?.throwIfAborted();
  return fetchControlPlane(path, init);
}

function requestProbeAccess(): Promise<boolean> {
  const dialog = elementById<HTMLDialogElement>('probeAuth');
  const form = elementById<HTMLFormElement>('probeAuthForm');
  const input = elementById<HTMLInputElement>('probeAuthToken');
  const submit = elementById<HTMLButtonElement>('probeAuthSubmit');
  const cancel = elementById<HTMLButtonElement>('probeAuthCancel');
  const status = elementById('probeAuthStatus');
  status.textContent = '';
  input.removeAttribute('aria-invalid');
  input.value = '';
  submit.disabled = false;
  dialog.showModal();
  input.focus();

  return new Promise((resolve) => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const finish = (success: boolean) => {
      controller.abort();
      input.value = '';
      dialog.close();
      resolve(success);
    };
    window.addEventListener('hashchange', () => finish(false), options);
    cancel.addEventListener('click', () => finish(false), options);
    dialog.addEventListener(
      'cancel',
      (event) => {
        event.preventDefault();
        finish(false);
      },
      options,
    );
    form.addEventListener(
      'submit',
      async (event) => {
        event.preventDefault();
        if (submit.disabled) return;
        const token = input.value.trim();
        input.value = '';
        if (!token) return;
        submit.disabled = true;
        status.textContent = '验证中…';
        try {
          const result = await fetchControlPlane('/api/observability/probe-session', {
            method: 'POST',
            headers: { 'X-Call-Graph-Token': token },
            redirect: 'error',
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (result.status === 204) {
            finish(true);
            return;
          }
          status.textContent = '探针令牌无效，请重试。';
          input.setAttribute('aria-invalid', 'true');
        } catch {
          if (controller.signal.aborted) return;
          status.textContent = '验证失败，请检查连接。';
        }
        submit.disabled = false;
        input.focus();
      },
      options,
    );
  });
}
