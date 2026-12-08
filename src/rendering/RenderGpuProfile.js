// Renderer context attributes are fixed on the first canvas.getContext call.
// Title and gameplay therefore share the same opt-in diagnostic profile.
export function getRenderGpuProfile(search = globalThis.location?.search ?? '') {
  const params = new URLSearchParams(search);
  const requested = params.get('renderDebug') === '1' ? params.get('renderGpu') : null;
  const mode = ['no-aa', 'no-shadows', 'compat'].includes(requested) ? requested : 'default';
  return Object.freeze({
    mode,
    antialias: mode !== 'no-aa' && mode !== 'compat',
    shadows: mode !== 'no-shadows' && mode !== 'compat'
  });
}
