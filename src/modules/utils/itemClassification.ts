/**
 * Shared classification helpers to prevent Custom Hardware or Custom Items
 * (whose descriptions may contain words like "Locker", e.g., "SS Locker Hinge",
 * "Locker Rubber", "Electro Anodised Locker Infill section") from being
 * misclassified as modular locker cabinets with fake dimensions & tier units.
 */

const HARDWARE_HSN_PREFIXES = ['8302', '7610', '7604', '3925', '4008', '7318', '7326', '8301'];
const HARDWARE_EXACT_UNITS = [
  'SET',
  'SETS',
  'PAIR',
  'PAIRS',
  'MTR',
  'RMT',
  'KG',
  'PKT',
  'BOX',
  'ROLL',
  'BUNDLE',
];
const MATERIAL_UNITS_WITH_KEYWORDS = [...HARDWARE_EXACT_UNITS, 'NOS', 'PCS', 'LOT'];
const NON_LOCKER_UNITS = [
  ...MATERIAL_UNITS_WITH_KEYWORDS,
  'SQFT',
  'SQM',
  'SFT',
  'SHEET',
  'SHEETS',
];

const HARDWARE_KEYWORD_REGEX =
  /\b(screw|screws|bolt|bolts|nut|nuts|washer|anchor|anchors|fastener|fasteners|channel|rail|hinge|hinges|lock|locks|cam lock|clamp|clamps|tape|stopper|fitting|fittings|bracket|brackets|handle|handles|knob|knobs|hook|hooks|coat hook|leg|legs|shoe|rubber|gasket|seal|infill|extrusion|profile|section|hardware)\b/i;

export function hasHardwareScope(doc: any): boolean {
  if (!doc || typeof doc !== 'object') return false;

  const scope = String(doc.quotationScope || doc.piScope || '').toUpperCase().trim();
  const qType = String(doc.quotationType || '').toLowerCase().trim();
  if (scope === 'HARDWARE' || scope === 'CUSTOM_HARDWARE' || qType === 'custom_hardware') {
    return true;
  }

  const other = String(doc.otherTerms || '');
  const general = String(doc.generalTerms || '');
  if (
    other.includes('[QUOTATION_SCOPE:HARDWARE]') ||
    other.includes('[PI_SCOPE:HARDWARE]') ||
    general.includes('[QUOTATION_SCOPE:HARDWARE]') ||
    general.includes('[PI_SCOPE:HARDWARE]')
  ) {
    return true;
  }

  const termsArr = Array.isArray(doc.terms)
    ? doc.terms
    : Array.isArray(doc.termsJson)
      ? doc.termsJson
      : [];

  return termsArr.some((t: any) => {
    const txt = typeof t === 'string' ? t : String(t?.text || '');
    return txt.includes('[PI_SCOPE:HARDWARE]') || txt.includes('[QUOTATION_SCOPE:HARDWARE]');
  });
}

export function isHardwareItem(item: any, docOrScope?: any): boolean {
  if (!item) return false;

  const isDocHardware =
    docOrScope === true ||
    String(docOrScope || '').toUpperCase() === 'HARDWARE' ||
    hasHardwareScope(docOrScope);

  if (isDocHardware) return true;

  const customSpecs =
    (typeof item.customSpecsJson === 'object' && item.customSpecsJson !== null
      ? item.customSpecsJson
      : typeof item.specsJson === 'object' && item.specsJson !== null
        ? item.specsJson
        : {}) || {};

  const sysCat = String(item.systemCategory || customSpecs.systemCategory || '').toLowerCase().trim();
  const itemType = String(item.itemType || customSpecs.itemType || '').toLowerCase().trim();

  if (itemType === 'hardware' || sysCat === 'hardware' || customSpecs.isHardware === true) {
    return true;
  }

  // Respect explicit non-hardware product categories
  if (sysCat === 'locker' || sysCat === 'cubicle' || sysCat === 'ump' || sysCat === 'board') {
    return false;
  }

  const hsn = String(item.hsnSac || item.hsnCode || customSpecs.hsnSac || '').trim();
  if (HARDWARE_HSN_PREFIXES.some((prefix) => hsn.startsWith(prefix))) {
    return true;
  }

  const descLower = String(item.description || item.itemDescription || '').toLowerCase();
  const unitUpper = String(item.unit || '').toUpperCase().trim();

  if (
    descLower.includes('cubicle') ||
    descLower.includes('toilet partition') ||
    descLower.includes('restroom partition')
  ) {
    return false;
  }

  // Unambiguously hardware/profile units (never used for whole locker/cubicle/board assemblies)
  if (HARDWARE_EXACT_UNITS.includes(unitUpper) && sysCat !== 'custom') {
    return true;
  }

  // Explicit hardware component terms (handles e.g. "SS Locker Hinge", "Locker Rubber", "Electro Anodised Locker Infill section")
  if ((MATERIAL_UNITS_WITH_KEYWORDS.includes(unitUpper) || !unitUpper) && HARDWARE_KEYWORD_REGEX.test(descLower)) {
    if (!descLower.includes('cabinet') && !descLower.includes('modular locker')) {
      return true;
    }
  }

  return false;
}

export function isLockerItem(item: any, docOrScope?: any): boolean {
  if (!item) return false;
  if (isHardwareItem(item, docOrScope)) return false;

  const customSpecs =
    (typeof item.customSpecsJson === 'object' && item.customSpecsJson !== null
      ? item.customSpecsJson
      : typeof item.specsJson === 'object' && item.specsJson !== null
        ? item.specsJson
        : {}) || {};

  const sysCat = String(item.systemCategory || customSpecs.systemCategory || '').toLowerCase().trim();
  const itemType = String(item.itemType || customSpecs.itemType || '').toLowerCase().trim();

  if (['board', 'ump', 'cubicle'].includes(sysCat)) return false;
  if (itemType === 'custom' || sysCat === 'custom' || item.isCustom === true || customSpecs.isCustom === true) {
    return sysCat === 'locker';
  }

  if (sysCat === 'locker') return true;

  const unitStr = String(item.unit || '').trim();
  const unitUpper = unitStr.toUpperCase();
  if (NON_LOCKER_UNITS.includes(unitUpper)) {
    return false;
  }

  const descLower = String(item.description || item.itemDescription || '').toLowerCase();
  const modelName = String(
    item.customModelName ||
      item.modelName ||
      customSpecs.customModelName ||
      customSpecs.modelName ||
      item.model?.title ||
      ''
  ).toLowerCase();
  const unitLower = unitStr.toLowerCase();

  return Boolean(
    descLower.includes('locker') ||
      /\btier\b/i.test(descLower) ||
      unitLower.includes('tier') ||
      (/^\d+$/.test(unitStr) && !descLower.includes('cubicle')) ||
      modelName.includes('locker')
  );
}
