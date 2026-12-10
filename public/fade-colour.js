// Colour for the fade sweep, shared by the server (which drives the lights) and the page
// (which shows a preset's start colour), so both always agree.
//
// The sweep steps through hue in OKLCh, a perceptual colour space, holding lightness and
// chroma constant. Equal steps of hue then look like equal steps of colour. HSV hue doesn't
// do that: the same number of degrees looks very different across the wheel, which made
// the primaries seem to linger and the in-between colours rush past.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.fadeColour = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  // Lightness is constant across the sweep, so no hue looks dimmer than another. Each hue
  // then uses as much colour (chroma) as the RGB gamut allows at that lightness, up to the cap.
  // Lower lightness made yellows look olive and brown; 0.75 keeps them clean, at the cost of
  // paler blues. Changing this one number is the knob for that trade-off.
  const LIGHTNESS = 0.75;
  const CHROMA_CAP = 0.3;

  // OKLab -> linear sRGB (Bjorn Ottosson's OKLab reference matrices).
  function oklabToLinear(L, a, b) {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s = s_ * s_ * s_;
    return [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
  }

  function inGamut(lin) {
    return lin.every((v) => v >= -0.0005 && v <= 1.0005);
  }

  // Linear light -> gamma-encoded sRGB, 0..1.
  function encode(x) {
    const c = Math.min(1, Math.max(0, x));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  }

  // Gamma-encoded sRGB, 0..1 -> linear light.
  function decode(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  // The largest chroma that stays inside the RGB gamut at this lightness and hue.
  function maxChroma(lightness, hueDeg) {
    const h = (hueDeg * Math.PI) / 180;
    let lo = 0;
    let hi = 0.4;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklabToLinear(lightness, mid * Math.cos(h), mid * Math.sin(h)))) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  // sRGB bytes [r, g, b] for an OKLCh colour, scaled by brightness (0..1).
  function colourAt(lightness, chroma, hueDeg, brightness = 1) {
    const h = (hueDeg * Math.PI) / 180;
    const lin = oklabToLinear(lightness, chroma * Math.cos(h), chroma * Math.sin(h));
    return lin.map((v) => Math.round(encode(v) * 255 * brightness));
  }

  // sRGB bytes [r, g, b] for a hue on the sweep, scaled by brightness (0..1).
  function fadeColour(hueDeg, brightness) {
    const chroma = Math.min(CHROMA_CAP, maxChroma(LIGHTNESS, hueDeg));
    return colourAt(LIGHTNESS, chroma, hueDeg, brightness);
  }

  // The OKLCh hue (whole degrees, 0-359) of an sRGB colour: the inverse of fadeColour's hue.
  // A grey has no hue, so it maps to 0.
  function hueOfColour(r, g, b) {
    const lr = decode(r / 255);
    const lg = decode(g / 255);
    const lb = decode(b / 255);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    if (Math.hypot(a, bb) < 0.01) return 0;
    const deg = (Math.atan2(bb, a) * 180) / Math.PI;
    return Math.round((deg + 360) % 360) % 360;
  }

  return { fadeColour, colourAt, hueOfColour, maxChroma, LIGHTNESS, CHROMA_CAP };
});
