const SPEC_KEY_PATTERN =
  /^\s*(?:Model|Make|Board|Board\s*Type|Thickness|Board\s*Thickness|Material|Color|Colour|Board\s*Color|Size|Cubicle\s*Size|Partition\s*Size|Locker\s*Dimension|Door|Door\s*Size|Height|Overall\s*Height|Hardware|Hardware\s*Package|Type|Category)\s*:/i;

const ORPHAN_LINE_SPEC_PATTERN =
  /(?:^|[\r\n]+|\s*\|\s*)(?:Model|Make|Board|Board\s*Type|Thickness|Board\s*Thickness|Material|Color|Colour|Board\s*Color|Size|Cubicle\s*Size|Partition\s*Size|Locker\s*Dimension|Door|Door\s*Size|Height|Overall\s*Height|Hardware|Hardware\s*Package|Category|Type)\s*:[^\r\n]*/gi;

const INLINE_LEAKED_SPEC_PATTERN =
  /\s+(?:Height|Overall\s*Height|Door|Door\s*Size|Thickness|Board\s*Thickness|Cubicle\s*Size|Partition\s*Size|Locker\s*Dimension)\s*:\s*(?:\d|N\/A)[^\r\n]*|\s+(?:Board|Board\s*Type)\s*:\s*(?:HPL|HDF|WOODEN|\d+\s*mm)[^\r\n]*|\s+(?:Category)\s*:\s*(?:custom|ump|locker|cubicle|board|hardware)\b[^\r\n]*|\s+(?:Hardware\s*Package)\s*:[^\r\n]*/gi;

const AUTO_CATEGORY_SUFFIX_PATTERN =
  /\s*\(\s*(?:Cubicles?|Urinal\s+(?:Modesty\s+)?Partitions?|Lockers?|Kids\s+Toilets?)\s*\)\s*$/i;

function splitTopLevelPipes(str: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') {
      depth++;
      current += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === '|' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }

  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

function isSpecBlock(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  if (SPEC_KEY_PATTERN.test(trimmed)) return true;

  const topParts = splitTopLevelPipes(trimmed);
  if (topParts.length >= 2 && topParts.some((p) => SPEC_KEY_PATTERN.test(p))) {
    return true;
  }

  return false;
}

function parseSpecPair(part: string, out: Record<string, string>) {
  const colonIdx = part.indexOf(':');
  if (colonIdx === -1) return;

  const k = part.substring(0, colonIdx).trim().toLowerCase();
  const v = stripTrailingUnbalancedParens(part.substring(colonIdx + 1).trim());
  if (!v) return;

  if (k === 'model') {
    out.customModelName = v;
  } else if (k === 'make') {
    out.make = v;
  } else if (k === 'category') {
    out.systemCategory = v.toLowerCase();
  } else if (k === 'type') {
    out.itemType = v.toLowerCase();
  } else if (k.includes('thick')) {
    out.boardThickness = v;
  } else if (k.includes('board') && !k.includes('color') && !k.includes('colour')) {
    const tokens = v.split(/\s+/).filter(Boolean);
    if (tokens.length === 1 && /^\d+(\.\d+)?\s*mm$/i.test(tokens[0])) {
      if (!out.boardThickness) out.boardThickness = tokens[0];
    } else if (tokens.length >= 2 && /^\d+(\.\d+)?\s*mm$/i.test(tokens[1])) {
      out.boardType = tokens[0];
      if (!out.boardThickness) out.boardThickness = tokens.slice(1).join(' ');
    } else {
      out.boardType = v;
    }
  } else if (k.includes('color') || k.includes('colour')) {
    out.boardColor = v;
  } else if (k.includes('size') && !k.includes('door')) {
    out.cubicleSize = v;
  } else if (k.includes('door')) {
    if (!v.toLowerCase().includes('n/a') && !v.toLowerCase().includes('divider screen')) {
      out.doorSize = v;
    }
  } else if (k.includes('height')) {
    out.overallHeight = v;
  } else if (k.includes('hardware') || k.includes('material')) {
    if (!v.toLowerCase().includes('wall clamps') && !v.toLowerCase().includes('cantilever')) {
      out.hardwarePackage = v;
    }
  }
}

function stripTrailingUnbalancedParens(text: string): string {
  let result = text.trim();
  let openCount = 0;
  let closeCount = 0;
  for (const ch of result) {
    if (ch === '(') openCount++;
    else if (ch === ')') closeCount++;
  }
  while (closeCount > openCount && result.endsWith(')')) {
    result = result.slice(0, -1).trim();
    closeCount--;
  }
  return result;
}

/**
 * Strips serialized specification parenthetical blocks (including nested parentheses
 * such as `(Height: 1995mm (including 150mm floor gap))`) and any corrupted leaked
 * spec fragments from an item description, returning both the clean text and parsed specs.
 */
export function stripBalancedSpecBlocks(desc: string): {
  cleanDesc: string;
  extractedSpecs: Record<string, string>;
} {
  const extractedSpecs: Record<string, string> = {};
  if (!desc) return { cleanDesc: '', extractedSpecs };

  // First remove known legacy inline divider-screen / wall-clamp strings
  let working = String(desc)
    .replace(/\s*\|\s*Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
    .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?\s*\|\s*/gi, '')
    .replace(/Door:\s*N\/A(?:\s*\(Divider\s*Screen\))?/gi, '')
    .replace(/\s*\|\s*Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^)\r\n|]*/gi, '')
    .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^)\r\n|]*\s*\|\s*/gi, '')
    .replace(/Hardware:\s*Grade\s*304\s*Wall\s*Clamps[^)\r\n|]*/gi, '');

  // Walk string with balanced parenthesis tracking so nested parens are removed atomically
  let clean = '';
  let i = 0;
  while (i < working.length) {
    if (working[i] === '(') {
      let depth = 1;
      let j = i + 1;
      while (j < working.length && depth > 0) {
        if (working[j] === '(') depth++;
        else if (working[j] === ')') depth--;
        j++;
      }

      const inner = depth === 0 ? working.slice(i + 1, j - 1) : working.slice(i + 1);
      if (isSpecBlock(inner)) {
        const parts = splitTopLevelPipes(inner);
        for (const p of parts) parseSpecPair(p, extractedSpecs);
        i = depth === 0 ? j : working.length;
        // Skip trailing horizontal whitespace after removed block
        while (i < working.length && (working[i] === ' ' || working[i] === '\t')) i++;
        continue;
      }
    }
    clean += working[i];
    i++;
  }

  // Extract & strip any orphaned unwrapped spec fragments (e.g. from previous regex corruption)
  clean = clean.replace(ORPHAN_LINE_SPEC_PATTERN, (match) => {
    const strippedLead = match.replace(/^[\s|]+/, '');
    for (const p of splitTopLevelPipes(strippedLead)) {
      parseSpecPair(p, extractedSpecs);
    }
    return '';
  });

  clean = clean.replace(INLINE_LEAKED_SPEC_PATTERN, (match) => {
    for (const p of splitTopLevelPipes(match.trim())) {
      parseSpecPair(p, extractedSpecs);
    }
    return '';
  });

  // Clean empty parens and stray punctuation
  clean = clean
    .replace(/\(\s*\|\s*/g, '(')
    .replace(/\s*\|\s*\)/g, ')')
    .replace(/\(\s*\)/g, '')
    .replace(/\s*\|\s*$/g, '')
    .replace(/^\s*\|\s*/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .trim();

  clean = stripTrailingUnbalancedParens(clean);

  // Clean trailing dangling dash separators
  clean = clean.replace(/\s*[—–-]\s*$/, '').trim();

  return { cleanDesc: clean, extractedSpecs };
}

function stripAutoTemplateWrapper(text: string, modelName?: string): string {
  let s = text.trim();
  const hadAutoCategorySuffix = AUTO_CATEGORY_SUFFIX_PATTERN.test(s);
  if (hadAutoCategorySuffix) {
    s = s.replace(AUTO_CATEGORY_SUFFIX_PATTERN, '').trim();
  }

  const trimmedModel = (modelName || '').trim();
  const modelStartsWithPacific = /^pacific\s+/i.test(trimmedModel);

  if (hadAutoCategorySuffix && /^pacific\s+/i.test(s)) {
    s = s.replace(/^pacific\s+/i, '').trim();
  } else if (
    trimmedModel &&
    !modelStartsWithPacific &&
    s.toLowerCase() === `pacific ${trimmedModel.toLowerCase()}`
  ) {
    s = s.replace(/^pacific\s+/i, '').trim();
  }

  return s;
}

/**
 * Returns the clean display heading for a PI line item.
 * For Cubicle, Locker, and UMP items, strips auto-generated prefixes/category suffixes
 * and returns ONLY the model name / heading in UPPERCASE.
 */
export function normalizePiItemHeading(
  rawDesc: string,
  opts: {
    isCubicle?: boolean;
    isLocker?: boolean;
    isUrinal?: boolean;
    isHardware?: boolean;
    isCustom?: boolean;
    modelName?: string;
  }
): string {
  const { cleanDesc } = stripBalancedSpecBlocks(rawDesc || '');
  let heading = cleanDesc;

  const isSystemHeading =
    !opts.isHardware && !opts.isCustom && Boolean(opts.isCubicle || opts.isLocker || opts.isUrinal);

  // Deduplicate "Left — Right" forms
  const dashMatch = heading.match(/^(.*?)\s*(?:—|–)\s*(.*)$/);
  if (dashMatch) {
    const leftRaw = dashMatch[1].trim();
    const rightRaw = dashMatch[2].trim();
    const leftClean = isSystemHeading ? stripAutoTemplateWrapper(leftRaw, opts.modelName) : leftRaw;
    const rightClean = isSystemHeading ? stripAutoTemplateWrapper(rightRaw, opts.modelName) : rightRaw;

    if (leftClean.toLowerCase() === rightClean.toLowerCase()) {
      heading = rightClean;
    } else if (rightClean.toLowerCase().startsWith(leftClean.toLowerCase())) {
      heading = rightClean;
    } else if (leftClean.toLowerCase().startsWith(rightClean.toLowerCase())) {
      heading = leftClean;
    }
  }

  if (isSystemHeading) {
    heading = stripAutoTemplateWrapper(heading, opts.modelName);
    heading = stripTrailingUnbalancedParens(heading);
    if (!heading && opts.modelName) {
      heading = stripAutoTemplateWrapper(opts.modelName, opts.modelName);
    }
    return heading.toUpperCase();
  }

  // Fix bare thickness titles like "12mm"
  if (/^(\d+\s*mm)$/i.test(heading)) {
    heading = `${heading} Compact Laminate Restroom Partition Board`;
  }

  return heading;
}
