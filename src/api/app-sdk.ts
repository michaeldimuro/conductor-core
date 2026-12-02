/**
 * `window.conductor`: the SDK every workspace app frame gets, injected into
 * each HTML page it serves (and at `_conductor/sdk.js`). It speaks to the
 * dashboard that frames the app over `postMessage`; the dashboard performs the
 * calls with the owner's session and answers. The frame itself is an opaque,
 * sandboxed origin: it never holds a credential.
 *
 * Kept as plain ES2019 so any app (no build step, any framework) can use it.
 */
export const APP_SDK_JS = String.raw`(function () {
  if (window.conductor) return;
  var seq = 0, pending = {}, handlers = [], ctx = null, readyFns = [], parentWin = window.parent;
  function post(msg) { msg.__conductor = 1; parentWin.postMessage(msg, '*'); }
  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      post({ type: 'call', id: id, method: method, params: params === undefined ? null : params });
    });
  }
  function q(o) { return o || undefined; }
  function enc(s) { return encodeURIComponent(String(s)); }
  function applyTheme(t) {
    if (!t) return;
    var root = document.documentElement;
    root.setAttribute('data-theme', t.mode);
    root.style.colorScheme = t.mode;
    var vars = t.vars || {};
    for (var k in vars) root.style.setProperty(k, vars[k]);
  }
  window.addEventListener('message', function (e) {
    if (e.source !== parentWin) return;
    var m = e.data;
    if (!m || m.__conductor !== 1) return;
    if (m.type === 'result' && pending[m.id]) {
      var p = pending[m.id]; delete pending[m.id];
      if (m.ok) p.resolve(m.value); else { var err = new Error(m.error || 'call failed'); err.code = m.code; p.reject(err); }
    } else if (m.type === 'context') {
      ctx = m.context; applyTheme(ctx.theme);
      var fns = readyFns; readyFns = [];
      fns.forEach(function (f) { try { f(ctx); } catch (x) { console.error(x); } });
      handlers.forEach(function (h) { if (h.name === 'context') try { h.fn(ctx); } catch (x) { console.error(x); } });
    } else if (m.type === 'event') {
      handlers.forEach(function (h) {
        if (h.name !== 'context' && (h.name === '*' || m.name.indexOf(h.name) === 0)) try { h.fn(m.payload, m.name); } catch (x) { console.error(x); }
      });
    }
  });
  var api = {
    get: function (path, query) { return call('api', { method: 'GET', path: path, query: q(query) }); },
    post: function (path, body) { return call('api', { method: 'POST', path: path, body: body }); },
    patch: function (path, body) { return call('api', { method: 'PATCH', path: path, body: body }); },
    put: function (path, body) { return call('api', { method: 'PUT', path: path, body: body }); },
    delete: function (path) { return call('api', { method: 'DELETE', path: path }); }
  };
  var c = {
    version: 1,
    /** Resolves with the context once the dashboard has sent it: { org, app, mount, theme, query } (query: the page URL's parameters, e.g. a notification link's ?deal=…; re-sent to conductor.on('context') when it changes). */
    ready: function (fn) {
      var pr = ctx ? Promise.resolve(ctx) : new Promise(function (r) { readyFns.push(r); });
      if (fn) pr.then(fn);
      return pr;
    },
    get context() { return ctx; },
    /** Org-relative REST calls, e.g. conductor.api.get('/issues', { status: 'todo' }). */
    api: api,
    trackers: {
      list: function () { return api.get('/trackers'); },
      get: function (slug) { return api.get('/trackers/' + enc(slug)); },
      records: function (slug, filter) {
        var f = filter || {}, o = {};
        if (f.stage) o.stage = [].concat(f.stage).join(',');
        if (f.q) o.q = f.q; if (f.open) o.open = 'true'; if (f.limit) o.limit = String(f.limit);
        return api.get('/trackers/' + enc(slug) + '/records', o);
      },
      record: function (id) { return api.get('/tracker-records/' + enc(id)); },
      upsert: function (slug, input) { return api.post('/trackers/' + enc(slug) + '/records', input); },
      update: function (id, patch) { return api.patch('/tracker-records/' + enc(id), patch); },
      log: function (id, entry) { return api.post('/tracker-records/' + enc(id) + '/events', entry); }
    },
    issues: {
      list: function (query) { return api.get('/issues', query); },
      get: function (ref) { return api.get('/issues/' + enc(ref)); },
      create: function (input) { return api.post('/issues', input); },
      update: function (ref, patch) { return api.patch('/issues/' + enc(ref), patch); },
      comment: function (ref, body) { return api.post('/issues/' + enc(ref) + '/comments', typeof body === 'string' ? { body: body } : body); }
    },
    goals: { list: function (query) { return api.get('/goals', query); } },
    agents: {
      list: function () { return api.get('/agents'); },
      get: function (ref) { return api.get('/agents/' + enc(ref)); },
      /** Send a chat message to an agent (it answers in its chat; watch 'chat.message'). */
      chat: function (ref, message) { return api.post('/agents/' + enc(ref) + '/chat', typeof message === 'string' ? { message: message } : message); }
    },
    /** This app's backend (its server module's tools and private datastore). */
    app: {
      call: function (tool, args) { return call('appcall', { tool: tool, args: args || {} }); },
      /** Push a notification into Conductor's feed: { title, body?, link?, level: info|success|warning|urgent, tag? } (urgent also reaches the owner's phone). */
      notify: function (n) { return call('notify', typeof n === 'string' ? { title: n } : n); },
      /** This app's badge in the sidebar: a count, a short text, { count | text, tone: info|good|warn|bad }, or null to clear. */
      badge: function (b) { return call('badge', { badge: b === undefined ? null : b }); }
    },
    /** Another app's backend in this organization. */
    apps: { call: function (slug, tool, args) { return call('appcall', { app: slug, tool: tool, args: args || {} }); } },
    /** This app's persistent key-value store (JSON values), shared with the agents that build it. */
    data: {
      list: function () { return call('data', { op: 'list' }); },
      all: function () { return call('data', { op: 'all' }); },
      get: function (key) { return call('data', { op: 'get', key: key }); },
      set: function (key, value) { return call('data', { op: 'set', key: key, value: value }); },
      delete: function (key) { return call('data', { op: 'delete', key: key }); }
    },
    /** An org file (artifact store path, or an org-relative API path to a file) as a data: URL for <img>, <video>, downloads. */
    fileUrl: function (path) { return call('file', { path: path }); },
    /** Live events: name prefix ('tracker.', 'issue.', 'app.data', '*') → fn(payload, name). Returns an unsubscribe function. */
    on: function (name, fn) {
      var h = { name: name, fn: fn }; handlers.push(h);
      if (name !== 'context') call('subscribe', { prefix: name }).catch(function () {});
      return function () { handlers = handlers.filter(function (x) { return x !== h; }); };
    },
    navigate: function (path) { return call('navigate', { path: path }); },
    openRecord: function (tracker, id) { return call('navigate', { path: '/trackers/' + enc(tracker) + '?record=' + enc(id) }); },
    toast: function (message, tone) { return call('toast', { message: String(message), tone: tone || 'info' }); },
    /** Set the frame height (record panels and Today widgets size themselves automatically). */
    resize: function (height) { return call('resize', { height: height }); }
  };
  window.conductor = c;
  var lastH = 0;
  function measure() {
    if (!ctx || ctx.mount.kind === 'page') return;
    var h = Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
    if (h && Math.abs(h - lastH) > 2) { lastH = h; post({ type: 'call', id: 0, method: 'resize', params: { height: h, auto: true } }); }
  }
  if (window.ResizeObserver) new ResizeObserver(measure).observe(document.documentElement);
  window.addEventListener('load', measure);
  c.ready(measure);
  window.addEventListener('error', function (e) { post({ type: 'call', id: 0, method: 'log', params: { level: 'error', message: String(e.message || e) } }); });
  post({ type: 'hello' });
})();
`;
