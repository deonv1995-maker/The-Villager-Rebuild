// Debug-only instrumentation around Three.js r180's public direct draw method.
// The normal renderer path is never wrapped unless renderDebug=1 is explicit.
export function describeRenderObject(object, material = null) {
  const names = [];
  for (let node = object; node && names.length < 3; node = node.parent) {
    if (node.name) names.push(node.name);
  }
  return [
    names.join('/') || object?.type || '(unnamed)',
    material?.name || material?.type
  ].filter(Boolean).join(' · ');
}

const describeError = error => String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 180);

export class RenderDrawDiagnostics {
  constructor(renderer, camera, { recover = false, report = console.error } = {}) {
    this.renderer = renderer;
    this.camera = camera;
    this.recover = recover;
    this.report = report;
    this.original = renderer.renderBufferDirect;
    this.reported = new Set();
    this.beginFrame();

    const diagnostics = this;
    this.wrapper = function (drawCamera, scene, geometry, material, object, group) {
      // Shadow cameras use the same method; trace the main camera only.
      if (drawCamera !== diagnostics.camera) {
        return diagnostics.original.apply(this, arguments);
      }
      diagnostics.attempted += 1;
      diagnostics.lastAttempt = describeRenderObject(object, material);
      try {
        const result = diagnostics.original.apply(this, arguments);
        diagnostics.completed += 1;
        diagnostics.lastCompleted = diagnostics.lastAttempt;
        return result;
      } catch (error) {
        diagnostics.failed += 1;
        const failure = diagnostics.lastAttempt + ': ' + describeError(error);
        diagnostics.firstFailure ??= failure;
        // Bound console output; keep the exact first failed object in the overlay.
        if (!diagnostics.reported.has(failure) && diagnostics.reported.size < 12) {
          diagnostics.reported.add(failure);
          diagnostics.report('[RENDER DRAW FAILED]', diagnostics.lastAttempt, error);
        }
        if (!diagnostics.recover) throw error;
        // Experimental device-test path only. Do not change mesh visibility,
        // materials, world state or the stable rendering configuration.
        return undefined;
      }
    };
    renderer.renderBufferDirect = this.wrapper;
  }

  beginFrame() {
    this.attempted = 0;
    this.completed = 0;
    this.failed = 0;
    this.lastAttempt = 'none';
    this.lastCompleted = 'none';
    this.firstFailure = null;
  }

  snapshot(frameError = null) {
    return {
      attempted: this.attempted,
      completed: this.completed,
      failed: this.failed,
      lastAttempt: this.lastAttempt,
      lastCompleted: this.lastCompleted,
      firstFailure: this.firstFailure,
      frameError: frameError == null ? null : describeError(frameError)
    };
  }

  dispose() {
    if (this.renderer.renderBufferDirect === this.wrapper) {
      this.renderer.renderBufferDirect = this.original;
    }
  }
}
