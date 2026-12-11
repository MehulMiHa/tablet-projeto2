(function () {
  'use strict';
  function portraitMarkup() {
    // The silhouette separates at its construction joints. The bars overlap the
    // upright slightly, preserving its continuous outline on fractional pixels.
    return '<svg class="eddy-assistant-portrait" viewBox="0 0 220 290" aria-hidden="true">' +
      '<g class="eddy-assistant-guides" fill="none" stroke="currentColor">' +
      '<path d="M33.5 101V268.5H188M33.5 184.5H168M67 194L109 238 151 194M109 238V257"/>' +
      '<path d="M33.5 101C33.5 58 64 23.5 108 23.5S183 59 185.5 101M59.6 100.4H100.4M119.6 100.4H160.4M79 124H141"/>' +
      '</g>' +
      '<g class="eddy-assistant-glyph" fill="currentColor">' +
      '<g data-stroke="spine"><path d="M22 99.8H45V280H22Z"/></g>' +
      '<g data-stroke="arch"><path d="M22 101C22 47 60 12 108 12c49 0 87 37 89 88h-23c-2-39-30-65-66-65S46 62 45 101Z"/></g>' +
      '<g fill="none" stroke="currentColor" stroke-width="5.2" stroke-linecap="round">' +
      '<g data-stroke="tie-stem"><path d="M109 238V258.2"/></g>' +
      '<g data-stroke="tie-left"><path d="M67 195L109 238"/></g>' +
      '<g data-stroke="tie-right"><path d="M151 195L109 238"/></g></g>' +
      '<g data-stroke="bar"><path d="M44.5 174H168V195H44.5Z"/></g>' +
      '<g data-stroke="base"><path d="M44.5 257H188V280H44.5Z"/></g>' +
      '<g class="eddy-assistant-head"><g class="eddy-assistant-eyes" fill="none" stroke="currentColor" stroke-width="5.2" stroke-linecap="round">' +
      '<g class="eddy-assistant-eye eddy-eye-left">' +
      '<g data-stroke="eye-left-arc"><path d="M59.6 100.4C60.4 88 68.8 81.2 80 81.2S99.6 88 100.4 100.4"/></g>' +
      '<g data-stroke="eye-left-base"><path d="M59.6 100.4H100.4"/></g></g>' +
      '<g class="eddy-assistant-eye eddy-eye-right">' +
      '<g data-stroke="eye-right-arc"><path d="M119.6 100.4C120.4 88 128.8 81.2 140 81.2S159.6 88 160.4 100.4"/></g>' +
      '<g data-stroke="eye-right-base"><path d="M119.6 100.4H160.4"/></g></g></g>' +
      '<g data-stroke="mouth"><path class="eddy-assistant-mouth" d="M79 124H141Q110 126 79 124Z"/></g></g></g>' +
      '<rect class="eddy-assistant-scan" x="12" width="196" height=".8"/>' +
      '</svg>';
  }
  window.EddyPortrait = { markup: portraitMarkup };
}());
