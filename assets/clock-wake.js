(function () {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';
  var duration = 1840;
  var points = 32;
  var current = null;
  var lastDigits = [];
  var lastDetails = [];

  // Open centre lines, with their own topology for each numeral. The finished
  // clock still uses the usual font: these are the paths the light travels on.
  var glyphs = {
    '0': ['M 50 7 C 20 7 12 27 12 50 C 12 77 21 93 50 93 C 78 93 88 76 88 50 C 88 24 79 7 50 7'],
    '1': ['M 26 24 Q 40 20 57 8 L 57 93'],
    '2': ['M 14 28 C 14 1 82 0 86 27 C 90 47 60 55 14 92 L 87 92'],
    '3': ['M 15 18 C 34 0 85 3 85 25 C 85 43 66 48 43 48 C 72 46 90 57 86 74 C 82 98 32 99 14 80'],
    '4': ['M 71 93 L 71 8 L 11 66 L 90 66'],
    '5': ['M 82 8 L 24 8 L 17 47 C 42 31 86 40 86 66 C 86 98 35 100 14 81'],
    '6': ['M 81 17 C 60 -4 17 4 13 49 C 9 76 21 94 49 94 C 75 94 89 80 87 64 C 85 45 56 33 16 54'],
    '7': ['M 15 9 L 87 9 Q 56 46 36 93'],
    '8': ['M 50 48 C 18 45 9 21 29 11 C 52 1 84 8 85 26 C 86 37 70 46 50 48 C 17 52 6 73 23 86 C 42 101 83 96 89 77 C 96 59 74 51 50 48'],
    '9': ['M 18 83 C 39 105 84 94 87 51 C 90 24 79 7 51 7 C 25 7 11 20 13 36 C 15 55 43 68 84 47'],
    ':': ['M 50 30 l 0 .1', 'M 50 70 l 0 .1']
  };
  var palettes = ['#b9ffe5', '#bcd7ff', '#fff0d4'];
  var detailVariants = ['clock-wake-rise', 'clock-wake-fold', 'clock-wake-sweep'];

  function make(tag, attributes) {
    var node = document.createElementNS(NS, tag);
    Object.keys(attributes || {}).forEach(function (key) { node.setAttribute(key, attributes[key]); });
    return node;
  }

  function clamp(value) { return Math.max(0, Math.min(1, value)); }
  function mix(a, b, amount) { return a + (b - a) * amount; }
  function ease(value) { value = clamp(value); return value * value * (3 - 2 * value); }
  function ramp(t, start, end) { return ease((t - start) / (end - start)); }
  function choose(history, index) {
    var previous = history[index];
    var value = previous === undefined ? Math.floor(Math.random() * 3) : (previous + 1 + Math.floor(Math.random() * 2)) % 3;
    history[index] = value;
    return value;
  }

  function pathSamples(group, definition, box) {
    var measure = make('path', { d: definition });
    group.appendChild(measure);
    var length = measure.getTotalLength();
    var values = [];
    for (var index = 0; index < points; index++) {
      var point = measure.getPointAtLength(length * index / (points - 1));
      values.push({ x: box.x + point.x / 100 * box.width, y: box.y + point.y / 100 * box.height });
    }
    measure.remove();
    return values;
  }

  function spark(group, color, width, opacity) {
    var path = make('path', { fill: 'none', stroke: color, 'stroke-width': width, 'stroke-linecap': 'round',
      'stroke-linejoin': 'round', opacity: opacity, 'vector-effect': 'non-scaling-stroke' });
    group.appendChild(path);
    return path;
  }

  function wordGeometry(time, screen) {
    var text = time.firstChild;
    if (!text || text.nodeType !== Node.TEXT_NODE || !/^\d{1,2}:\d{2}$/.test(text.data)) return [];
    var style = getComputedStyle(time);
    var size = parseFloat(style.fontSize);
    var canvas = document.createElement('canvas');
    var context = canvas.getContext('2d');
    if (!context) return [];
    context.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
    var font = context.measureText('08');
    var range = document.createRange();
    return Array.from(text.data).map(function (character, index) {
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      var rect = range.getBoundingClientRect();
      var metric = context.measureText(character);
      var height = size * .74;
      var baseline = rect.top + (rect.height + (font.fontBoundingBoxAscent || size * .95) - (font.fontBoundingBoxDescent || size * .23)) / 2;
      var width = character === ':' ? rect.width * .52 : Math.min(rect.width * .95, size * .59);
      var midpoint = rect.left + metric.width / 2 - screen.left;
      return { character: character, x: midpoint - width / 2, y: baseline - height - screen.top, width: width, height: height };
    });
  }

  function digit(svg, box, index, count, screen, forced) {
    var variant = forced === undefined ? choose(lastDigits, index) : forced;
    var center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    var sign = index % 2 === 0 ? -1 : 1;
    var sideways = index < count / 2 ? -1 : 1;
    var color = palettes[variant];
    var group = make('g', { 'data-variant': variant, 'data-glyph': box.character });
    svg.appendChild(group);
    var strokes = glyphs[box.character].map(function (definition) {
      var target = pathSamples(group, definition, box);
      var halo = spark(group, color, 2, 0);
      var ink = spark(group, color, 2, 0);
      var tip = make('circle', { r: 2, fill: '#fff', opacity: 0 });
      group.appendChild(tip);
      return { target: target, ink: ink, halo: halo, tip: tip };
    });

    return function draw(elapsed) {
      var t = (elapsed - (index * 49 + variant * 22)) / (box.character === ':' ? 1110 : 1340);
      var travel = ramp(t, 0, .43);
      var form = ramp(t, .26, .91);
      var arrival = ramp(t, .58, .91);
      var fade = (1 - ramp(t, .84, 1.05)) * ramp(t, 0, .17);
      var bend = Math.sin(Math.PI * travel) * box.height * .26;
      strokes.forEach(function (stroke, part) {
        var trace = stroke.target.map(function (target, i) {
          var u = i / (points - 1) - .5;
          var length = box.height * (.27 + travel * .16);
          var x, y;
          if (variant === 0) {
            // A straight edge thread threads into place and unfurls into the digit.
            x = mix(sideways < 0 ? -18 : screen.width + 18, center.x, travel) + bend + u * length * .12;
            y = center.y + sign * (1 - travel) * box.height * .61 + u * length;
          } else if (variant === 1) {
            // An orbit loses its spin as its open curve resolves into the numeral.
            var angle = u * Math.PI * 1.5 + sign * (1 - travel) * Math.PI * 1.8;
            var radius = length * .42;
            x = center.x + Math.cos(angle) * radius + sideways * (1 - travel) * box.width;
            y = mix(sign < 0 ? -28 : screen.height + 28, center.y, travel) + Math.sin(angle) * radius;
          } else {
            // A short chevron folds twice as it comes in across the clock.
            x = center.x + sideways * (1 - travel) * Math.min(screen.width * .38, box.height * 2.6) + u * length;
            y = center.y + sign * (1 - travel) * box.height * 1.2 + Math.abs(u) * length * (1.4 - travel);
          }
          var twist = Math.sin(u * Math.PI * 2 + travel * 4) * bend * (1 - form);
          return [mix(x, target.x, form) + twist, mix(y + part * box.height * .16, target.y, form)];
        });
        var data = trace.map(function (point, i) { return (i ? 'L' : 'M') + point[0].toFixed(1) + ' ' + point[1].toFixed(1); }).join(' ');
        stroke.ink.setAttribute('d', data);
        stroke.halo.setAttribute('d', data);
        var weight = mix(1.8 + travel * 1.2, Math.max(3, box.height * .071), arrival);
        stroke.ink.setAttribute('stroke-width', weight.toFixed(2));
        stroke.ink.setAttribute('opacity', fade.toFixed(3));
        stroke.halo.setAttribute('stroke-width', (weight + 5).toFixed(2));
        stroke.halo.setAttribute('opacity', (fade * .22).toFixed(3));
        var head = trace[sign < 0 ? trace.length - 1 : 0];
        stroke.tip.setAttribute('cx', head[0].toFixed(1));
        stroke.tip.setAttribute('cy', head[1].toFixed(1));
        stroke.tip.setAttribute('opacity', (fade * (1 - arrival)).toFixed(3));
      });
    };
  }

  function detail(svg, element, index, screen, originY, forced) {
    var rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return function () {};
    var variant = forced === undefined ? choose(lastDetails, index) : forced;
    var x = rect.left + rect.width / 2 - screen.left;
    var y = rect.top + rect.height / 2 - screen.top;
    var width = rect.width * .47;
    var line = spark(svg, palettes[variant], 1.5, 0);
    element.classList.add(detailVariants[variant]);
    element.style.setProperty('--clock-wake-side', index === 0 ? '1' : '-1');
    var delay = index === 0 ? 960 : 1030 + Math.min(index, 4) * 35;
    element.style.setProperty('--clock-wake-delay', delay + 'ms');
    return function draw(elapsed) {
      var t = (elapsed - delay + 240) / 850;
      var open = ramp(t, .05, .83);
      var intoPlace = ramp(t, 0, .65);
      var cy = mix(originY, y, intoPlace);
      var reach = width * open;
      var arch = (1 - open) * (y - originY) * (variant === 1 ? .5 : .19);
      var skew = variant === 2 ? (1 - open) * width : 0;
      line.setAttribute('d', 'M ' + (x - reach + skew) + ' ' + cy + ' Q ' + x + ' ' + (cy + arch) + ' ' + (x + reach) + ' ' + cy);
      line.setAttribute('opacity', (.65 * ramp(t, 0, .24) * (1 - ramp(t, .55, 1))).toFixed(3));
    };
  }

  function cancel() {
    if (!current) return;
    var run = current;
    current = null;
    cancelAnimationFrame(run.frame);
    run.ambient.classList.remove('clock-wake-playing');
    run.details.forEach(function (element) {
      detailVariants.forEach(function (variant) { element.classList.remove(variant); });
      element.style.removeProperty('--clock-wake-side');
      element.style.removeProperty('--clock-wake-delay');
    });
    run.svg.remove();
  }

  function play(forced) {
    cancel();
    if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var ambient = document.getElementById('ambient');
    var clock = document.getElementById('ambientTime');
    var date = document.getElementById('ambientDate');
    var weather = document.getElementById('ambientWeather');
    if (!ambient || !clock || !date || !weather) return;
    var details = [date].concat(Array.from(weather.children));
    var rect = ambient.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var boxes = wordGeometry(clock, rect);
    if (!boxes.length) return;
    var svg = make('svg', { class: 'clock-wake-art', 'aria-hidden': 'true', viewBox: '0 0 ' + rect.width + ' ' + rect.height });
    ambient.appendChild(svg);
    var run = { ambient: ambient, svg: svg, details: details, frame: 0 };
    current = run;
    try {
      function variantAt(index) {
        if (typeof forced !== 'object' || !forced) return forced;
        // Each group of three passes rotates every position through all
        // variants. The next group changes their relative arrangement.
        var salt = Math.floor(forced.group / Math.pow(3, index % 3)) % 3;
        return (forced.phase + salt + Math.floor(index / 3) * forced.group) % 3;
      }
      var draw = boxes.map(function (box, index) { return digit(svg, box, index, boxes.length, rect, variantAt(index)); });
      details.forEach(function (element, index) { draw.push(detail(svg, element, index, rect, boxes[0].y + boxes[0].height / 2, variantAt(boxes.length + index))); });
      var start = performance.now();
      ambient.classList.add('clock-wake-playing');
      function tick(now) {
        if (current !== run) return;
        var elapsed = now - start;
        if (elapsed >= duration || document.hidden || document.body.dataset.sleep === 'true' ||
            document.body.dataset.screen !== 'clock' || document.body.dataset.assistant === 'true') { cancel(); return; }
        draw.forEach(function (render) { render(elapsed); });
        run.frame = requestAnimationFrame(tick);
      }
      tick(start);
    } catch (_) { cancel(); }
  }

  window.addEventListener('resize', cancel);
  document.addEventListener('visibilitychange', function () { if (document.hidden) cancel(); });
  window.addEventListener('pagehide', cancel);
  window.EddyClockWake = { play: play, cancel: cancel };
}());
