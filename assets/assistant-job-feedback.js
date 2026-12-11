(function () {
  'use strict';

  var options = null;
  var records = new Map();
  var latest = null;
  var ttl = 15 * 60 * 1000;
  var freshness = 30000;
  var maximum = 16;
  var uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function now() { return options && typeof options.now === 'function' ? options.now() : Date.now(); }
  function stamp(value) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value !== 'string') return 0;
    var parsed = Date.parse(value);
    return isFinite(parsed) ? parsed : 0;
  }
  function prune(time) {
    records.forEach(function (record, id) { if (time >= record.expiresAt || time < record.createdAt - 5000) records.delete(id); });
    while (records.size > maximum) records.delete(records.keys().next().value);
  }
  function fresh(time) {
    if (!latest) return false;
    var terminal = latest.status === 'failed' || latest.status === 'interrupted' || latest.status === 'cancelled';
    var updatedAt = terminal ? latest.jobUpdatedAt : latest.updatedAt;
    return (terminal || latest.online) && updatedAt > 0 && time - updatedAt <= freshness && updatedAt - time <= 5000;
  }
  function reconcile(time) {
    if (!fresh(time)) return;
    var record = records.get(latest.id);
    if (!record) return;
    if (latest.status === 'cancelled') { records.delete(latest.id); return; }
    if (latest.jobUpdatedAt && record.jobUpdatedAt && latest.jobUpdatedAt < record.jobUpdatedAt) return;
    record.jobUpdatedAt = latest.jobUpdatedAt || record.jobUpdatedAt;
    if (latest.status === 'failed' || latest.status === 'interrupted') {
      if (!record.failureSent) record.pending = latest.status;
    } else if (latest.status === 'completed') {
      record.pending = !record.startSent && !record.completedSent && !record.failureSent ? 'completed' : null;
    } else if (latest.status === 'running') {
      if (!record.startSent && !record.failureSent && !record.completedSent) record.pending = 'running';
    } else if (record.pending === 'running') {
      // Preparing, starting or paused is not a new confirmation of movement.
      record.pending = null;
    }
  }
  function text(kind) {
    if (kind === 'running') return 'O Rocky já iniciou a limpeza pedida.';
    if (kind === 'completed') return 'A limpeza pedida já terminou.';
    if (kind === 'interrupted') return 'O acompanhamento da limpeza do Rocky foi interrompido. Verifica o estado no tablet.';
    return 'O pedido de limpeza ao Rocky falhou. Verifica o estado no tablet.';
  }
  function flush() {
    if (!options) return false;
    var time = now();
    prune(time); reconcile(time);
    if (!fresh(time)) return false;
    var record = records.get(latest.id);
    if (!record || !record.pending) return false;
    try { if (typeof options.canAnnounce !== 'function' || options.canAnnounce() !== true) return false; }
    catch (_) { return false; }
    var kind = record.pending;
    try {
      if (typeof options.announce !== 'function' || options.announce(text(kind)) === false) return false;
    } catch (_) { return false; }
    if (kind === 'running') record.startSent = true;
    else if (kind === 'completed') record.completedSent = true;
    else record.failureSent = true;
    record.pending = null;
    // At most one native speech request per flush. Native completion or a new
    // state observation can release another deferred notification safely.
    return true;
  }
  function mount(configuration) {
    records.clear(); latest = null;
    options = configuration || {};
  }
  function track(actions) {
    if (!options || !Array.isArray(actions)) return;
    var time = now();
    prune(time);
    actions.slice(-maximum).forEach(function (action) {
      if (!action || action.name !== 'clean_rooms' || action.ok !== true || typeof action.jobId !== 'string' || !uuid.test(action.jobId)) return;
      var id = action.jobId.toLowerCase();
      if (!records.has(id)) records.set(id, { createdAt: time, expiresAt: time + ttl, startSent: false, completedSent: false, failureSent: false, pending: null, jobUpdatedAt: 0 });
    });
    prune(time); flush();
  }
  function observe(state) {
    if (!options) return;
    var robot = state && state.robot;
    var job = robot && robot.currentJob;
    var connection = state && state.connections && state.connections.robot;
    var unconfirmed = job && job.status === 'failed' && /não confirmou o início da limpeza/i.test(job.error || job.message || '');
    if (unconfirmed && typeof job.id === 'string') records.delete(job.id.toLowerCase());
    latest = job && !unconfirmed && typeof job.id === 'string' && uuid.test(job.id) ? {
      id: job.id.toLowerCase(), status: job.status,
      updatedAt: stamp(robot.updatedAt), jobUpdatedAt: stamp(job.updatedAt),
      online: robot.online === true && robot.stale !== true && (!connection || connection.online !== false)
    } : null;
    // Retain only the small acknowledgement fields, never robot messages,
    // external error strings, room names, credentials or map information.
    flush();
  }
  function cancel() { records.clear(); latest = null; }
  function close() { cancel(); options = null; }

  window.EddyJobFeedback = { mount: mount, track: track, observe: observe, flush: flush, cancel: cancel, close: close };
})();
