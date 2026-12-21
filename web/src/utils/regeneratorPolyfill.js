// Must be imported before @pdf-lib/fontkit so Indic shaping (StateMachine.match)
// has access to the global regeneratorRuntime it expects.
import regeneratorRuntime from 'regenerator-runtime';

if (typeof globalThis !== 'undefined' && !globalThis.regeneratorRuntime) {
  globalThis.regeneratorRuntime = regeneratorRuntime;
}

export default regeneratorRuntime;
