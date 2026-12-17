// Asks Chrome for the microphone on behalf of the side panel (which cannot
// show the prompt itself), then closes.
import { mowu, setPose } from './mowu.js';

const figure = mowu({ pose: 'ki', size: 120, label: 'Mowu tend l’oreille' });
document.getElementById('mowu').append(figure);
const state = document.getElementById('state');

async function allow() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    setPose(figure, 'ja');
    state.className = 'ok';
    state.textContent = "C'est bon ! Revenez au panneau : je vous écoute.";
    document.getElementById('allow').hidden = true;
    chrome.runtime.sendMessage({ type: 'pilote:mic-ready' }).catch(() => {});
    setTimeout(() => window.close(), 1600);
  } catch (e) {
    setPose(figure, 'ue');
    state.className = 'no';
    state.textContent = e.name === 'NotFoundError' ? "Aucun micro n'a été trouvé sur cet ordinateur." : 'Le micro est bloqué pour Mowu.';
    document.getElementById('blocked').hidden = e.name === 'NotFoundError';
  }
}

document.getElementById('allow').addEventListener('click', allow);
navigator.permissions.query({ name: 'microphone' }).then((p) => {
  if (p.state === 'granted') allow();
  if (p.state === 'denied') {
    setPose(figure, 'ue');
    state.className = 'no';
    state.textContent = 'Le micro est bloqué pour Mowu.';
    document.getElementById('blocked').hidden = false;
  }
}).catch(() => {});
