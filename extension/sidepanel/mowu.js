// Mowu, Gam'in's assistant and the team's companion (drawn from the user's own Mowu character):
// a round blue creature with an antenna of three coloured tiles.
// Poses: n (idle), hi (waves hello), ja (happy), ue (sad), ho (surprised), ka (asks),
// ki (listens), de (thinks). The animations live in style.css (.mowu).

const FIGURE = `
<ellipse class="shd" cx="110" cy="229" rx="58" ry="7"/>
<g class="jump">
  <ellipse class="ft" cx="84" cy="216" rx="19" ry="10"/><ellipse class="ft" cx="136" cy="216" rx="19" ry="10"/>
  <g class="sq"><g class="br">
    <g class="ant">
      <path class="stem" d="M110 68 C106 58 120 56 116 47 C113 41 106 45 110 50 C114 54 121 48 120 36"/>
      <path class="stem" d="M101 33 L120 27 L139 21"/>
      <rect class="tl" x="94" y="26" width="14" height="14" rx="3.5" fill="#ff6a5c"/>
      <rect class="tl" x="113" y="20" width="14" height="14" rx="3.5" fill="#ffc61f"/>
      <rect class="tl tl-emo" x="132" y="14" width="14" height="14" rx="3.5" fill="#ff5aa8"/>
    </g>
    <g class="earL"><path class="b" d="M48 92 L39 106 L57 97Z"/><circle class="b" cx="62" cy="80" r="21"/><circle class="l" cx="62" cy="80" r="12"/></g>
    <g class="earR"><path class="b" d="M172 92 L181 106 L163 97Z"/><circle class="b" cx="158" cy="80" r="21"/><circle class="l" cx="158" cy="80" r="12"/></g>
    <path class="b" d="M110 64 C150 64 172 90 170 126 C176 148 182 176 174 196 C166 214 140 219 110 219 C80 219 54 214 46 196 C38 176 44 148 50 126 C48 90 70 64 110 64Z"/>
    <ellipse class="l" cx="110" cy="176" rx="45" ry="36"/>
    <rect x="81" y="164" width="58" height="22" rx="6" fill="#fff" stroke="#141a4a" stroke-width="2.5"/>
    <text x="110" y="180" text-anchor="middle" font-family="ui-rounded, 'SF Pro Rounded', system-ui, sans-serif" font-weight="700" font-size="15" fill="#141a4a">mowu</text>
    <g class="face">
      <path class="ln" data-v="ue" d="M78 97 L94 102 M142 97 L126 102"/>
      <g class="eye eL" data-v="n hi ue ho ka ki de"><ellipse class="ink" cx="88" cy="112" rx="9" ry="11"/><circle cx="85" cy="107" r="3.2" fill="#fff"/><circle cx="91" cy="116" r="1.6" fill="#fff"/></g>
      <g class="eye eR" data-v="n hi ue ho ka ki de"><ellipse class="ink" cx="132" cy="112" rx="9" ry="11"/><circle cx="129" cy="107" r="3.2" fill="#fff"/><circle cx="135" cy="116" r="1.6" fill="#fff"/></g>
      <path class="ln" data-v="ja" d="M80 114 Q88 104 96 114 M124 114 Q132 104 140 114"/>
      <ellipse cx="74" cy="128" rx="8" ry="5" fill="#ff8fb0"/><ellipse cx="146" cy="128" rx="8" ry="5" fill="#ff8fb0"/>
      <ellipse class="ink" cx="110" cy="121" rx="3.2" ry="2.2"/>
      <path class="ln" data-v="n hi ka" d="M101 127 Q105.5 133 110 127.5 Q114.5 133 119 127"/>
      <g data-v="ja"><path class="ink" d="M99 127 Q110 146 121 127Z"/><ellipse cx="110" cy="137" rx="5" ry="3" fill="#ff8fb0"/></g>
      <path class="ln" data-v="ue" d="M102 136 Q110 129 118 136"/>
      <ellipse class="ink" data-v="ho" cx="110" cy="135" rx="5.5" ry="7.5"/>
      <ellipse class="ink" data-v="ki" cx="110" cy="133" rx="3.4" ry="3.8"/>
      <path class="ln" data-v="de" d="M103 132 L117 130"/>
      <path class="tear" data-v="ue" d="M94 122 C90 128 90 132 94 132 C98 132 98 128 94 122Z" fill="#8fd8ff" stroke="#141a4a" stroke-width="1.5"/>
    </g>
    <g class="armL"><ellipse class="b" cx="44" cy="162" rx="10" ry="19" transform="rotate(18 44 162)"/></g>
    <g class="armR"><ellipse class="b" cx="176" cy="162" rx="10" ry="19" transform="rotate(-18 176 162)"/></g>
  </g></g>
</g>
<g data-v="ja">
  <path class="spk" style="--dx:-62px;--dy:-26px" d="M110 52 L113 58 L119 60 L113 62 L110 68 L107 62 L101 60 L107 58Z" fill="#ffc61f"/>
  <path class="spk" style="--dx:-34px;--dy:-50px" d="M110 52 L113 58 L119 60 L113 62 L110 68 L107 62 L101 60 L107 58Z" fill="#ff5aa8"/>
  <path class="spk" style="--dx:4px;--dy:-58px" d="M110 52 L113 58 L119 60 L113 62 L110 68 L107 62 L101 60 L107 58Z" fill="#ff6a5c"/>
  <path class="spk" style="--dx:44px;--dy:-46px" d="M110 52 L113 58 L119 60 L113 62 L110 68 L107 62 L101 60 L107 58Z" fill="#ffc61f"/>
  <path class="spk" style="--dx:66px;--dy:-18px" d="M110 52 L113 58 L119 60 L113 62 L110 68 L107 62 L101 60 L107 58Z" fill="#ff5aa8"/>
</g>
<text class="fx ex" data-v="ho" x="182" y="68" fill="#ff6a5c">!</text>
<text class="fx qk" data-v="ka" x="182" y="68" fill="#ffc61f">?</text>
<g data-v="ki">
  <path class="wv" style="--d:0s" d="M34 66 Q25 80 34 94"/>
  <path class="wv" style="--d:.3s" d="M24 60 Q13 80 24 100"/>
  <path class="wv" style="--d:.6s" d="M14 54 Q1 80 14 106"/>
</g>
<g data-v="de"><circle class="dt ink" style="--d:0s" cx="152" cy="54" r="4"/><circle class="dt ink" style="--d:.15s" cx="165" cy="43" r="5"/><circle class="dt ink" style="--d:.3s" cx="180" cy="30" r="6.5"/></g>`;

const NS = 'http://www.w3.org/2000/svg';

function build(viewBox, cls, size, label) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', size);
  svg.setAttribute('height', Math.round(size * (viewBox === FULL ? 240 / 220 : 1)));
  svg.setAttribute('class', cls);
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = FIGURE;
  return svg;
}

const FULL = '0 0 220 240';
const HEAD = '35 12 150 150';

// The whole Mowu, animated.
export function mowu({ pose = 'n', size = 120, label = 'Mowu' } = {}) {
  const svg = build(FULL, 'mowu', size, label);
  setPose(svg, pose);
  return svg;
}

// Mowu's head (logo, avatar). Blinks, nothing more unless `live`.
export function mowuHead(size = 24, { pose = 'n', live = false } = {}) {
  const svg = build(HEAD, `mowu head ${live ? 'live' : ''}`, size, null);
  setPose(svg, pose);
  return svg;
}

// Change pose; the same pose again replays its animation.
export function setPose(svg, pose = 'n') {
  for (const el of svg.querySelectorAll('[data-v]')) el.style.display = el.dataset.v.split(' ').includes(pose) ? '' : 'none';
  svg.removeAttribute('data-p');
  void svg.getBoundingClientRect();
  svg.setAttribute('data-p', pose);
}

// The tips Mowu gives (help screen and the "new task" view): [icon, title, text].
export const TIPS = [
  ['layers', 'Une tâche par onglet', "Chaque tâche a son groupe d'onglets. Lancez-en une autre dans un autre onglet : on travaille sur les deux en même temps."],
  ['shield', "Je demande avant d'agir", 'Avant de cliquer ou de taper sur un site, je vous demande la permission, une fois par site.'],
  ['mic', 'Parlez-moi', 'Touchez le micro pour me dicter votre demande au lieu de la taper.'],
  ['lock', 'Vos mots de passe restent secrets', "Je tape vos identifiants moi-même, seulement sur le bon site : le modèle ne les voit jamais."],
  ['memory', 'Je me souviens', 'Dites « retiens que… » et je le garderai pour les prochaines tâches (onglet Mémoire).'],
  ['folder', 'Des fichiers', 'Glissez un fichier sur le panneau : je peux le lire ou le déposer dans un formulaire. Je sais aussi télécharger et créer des documents.'],
  ['star', 'Refaire une tâche', 'Après une tâche, touchez « Mémoriser » : vous la relancerez en un clic depuis Tâches.'],
  ['history', 'Reprendre une conversation', "Vos conversations sont dans Historique : rouvrez-en une, je reprends où on s'était arrêtés."],
];
