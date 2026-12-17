// Voice dictation for the message box, with Chrome's speech recognition
// (Web Speech API). Chrome recognises the speech on the device when it can,
// otherwise with its online speech service. Text appears live in the box;
// the user reads it and sends it (or it is sent when dictation ends, if
// they chose that in the settings).
//
// A side panel cannot show Chrome's microphone prompt, so the first time
// the microphone is allowed from a tab of the extension (mic.html); the
// permission then holds for the panel too.

// Looked up when needed (a test, or a polyfill, may provide it later).
const recognizer = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;

export const dictationSupported = () => !!recognizer();

// Language code for the recognition: the setting, else the browser's.
export function dictationLang(setting) {
  if (setting && setting !== 'auto') return setting;
  const l = navigator.language || 'fr-FR';
  return l.includes('-') ? l : { fr: 'fr-FR', en: 'en-US', es: 'es-ES', de: 'de-DE', it: 'it-IT', pt: 'pt-PT', nl: 'nl-NL' }[l] || l;
}

async function micPermission() {
  try {
    return (await navigator.permissions.query({ name: 'microphone' })).state; // granted | prompt | denied
  } catch {
    return 'prompt';
  }
}

// On-device recognition, when this Chrome has the language installed.
async function onDevice(SR, lang) {
  try {
    if (typeof SR.available !== 'function') return false;
    return (await SR.available({ langs: [lang], processLocally: true })) === 'available';
  } catch {
    return false;
  }
}

const ERRORS = {
  'no-speech': "Je n'ai rien entendu. Touchez le micro et parlez.",
  'audio-capture': "Aucun micro n'est disponible. Vérifiez qu'il est branché et autorisé dans les réglages de l'ordinateur.",
  network: "La dictée n'a pas pu joindre le service vocal de Chrome. Vérifiez la connexion Internet.",
  'service-not-allowed': "Chrome refuse la dictée ici. Elle demande un Chrome avec le service vocal de Google (pas Chromium).",
  'language-not-supported': "Cette langue n'est pas prise en charge par la dictée : changez-la dans les réglages.",
};

// input: the textarea; ui: { setListening(on, info), notice(text, icon), onFinal(text), askPermission(state) }
export function createDictation({ input, getLang, ui }) {
  let rec = null;
  let base = '';
  let finalText = '';

  const write = (interim = '') => {
    input.value = base + finalText + interim;
    input.dispatchEvent(new Event('input'));
    input.scrollTop = input.scrollHeight;
  };

  async function start() {
    const SR = recognizer();
    if (!SR) return ui.notice("Ce navigateur ne propose pas la dictée vocale.", 'alert');
    const perm = await micPermission();
    if (perm !== 'granted') return ui.askPermission(perm);

    const lang = dictationLang(getLang());
    rec = new SR();
    rec.lang = lang;
    rec.continuous = true;
    rec.interimResults = true;
    const local = await onDevice(SR, lang);
    if (local) rec.processLocally = true;

    const before = input.value;
    base = before && !/\s$/.test(before) ? before + ' ' : before;
    finalText = '';

    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript.trim() + ' ';
        else interim += r[0].transcript;
      }
      write(interim);
    };
    rec.onerror = (e) => {
      if (e.error === 'aborted') return;
      if (e.error === 'not-allowed') return ui.askPermission('denied');
      ui.notice(ERRORS[e.error] || `La dictée s'est arrêtée (${e.error}).`, e.error === 'no-speech' ? 'info' : 'alert');
    };
    rec.onend = () => {
      const text = finalText.trim();
      write();
      input.value = input.value.replace(/\s+$/, '');
      input.dispatchEvent(new Event('input'));
      rec = null;
      ui.setListening(false);
      if (text) ui.onFinal(text);
    };
    try {
      rec.start();
      ui.setListening(true, { lang, local });
    } catch (e) {
      rec = null;
      ui.notice(`La dictée n'a pas démarré : ${e.message}`, 'alert');
    }
  }

  return {
    get listening() { return !!rec; },
    toggle() { return rec ? this.stop() : start(); },
    start,
    // Stops; what was heard stays in the box.
    stop() {
      if (rec) rec.stop();
    },
    // Stops at once and leaves the box as it is (the message is being sent).
    abort() {
      if (!rec) return;
      rec.onresult = rec.onend = rec.onerror = null;
      rec.abort();
      rec = null;
      ui.setListening(false);
    },
  };
}
