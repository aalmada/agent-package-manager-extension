import { Document, isMap, isNode, isScalar, isSeq, parseDocument, visit, YAMLMap, type YAMLSeq } from 'yaml';
import { containsUrlCredentials } from '../apm/redact';
import { parseProjectMarketplaces } from '../apm/manifest';

/** One `marketplaces:` entry as APM declares it in `apm.yml`: only `name`, `source`, and optional `ref`. */
export interface DeclaredMarketplace { name: string; source: string; ref?: string }

const NAME = /^[A-Za-z0-9._-]+$/;
const KEY = 'marketplaces';
const ANCHOR_GUIDANCE = 'APM does not support YAML anchors or aliases in apm.yml; expand them first.';
const control = (value: string) => [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const isJsonUrl = (source: string) => /^https?:\/\//i.test(source) && /\.json(?:[?#]|$)/i.test(source);
const isLocal = (source: string) => source.startsWith('/') || source.startsWith('~') || source.startsWith('file://') || source.startsWith('\\\\') ||
  /^[A-Za-z]:[\\/]/.test(source) || source.startsWith('.');

export function splitDeclaredMarketplaceRef(source: string): { source: string; ref?: string } {
  const index = isLocal(source) ? -1 : source.indexOf('#');
  return index < 0 ? { source } : { source: source.slice(0, index), ref: source.slice(index + 1) };
}

export function validateMarketplaceName(name: string): string | undefined {
  return NAME.test(name) ? undefined : 'Use only letters, digits, ".", "_", and "-".';
}

/** Validates the user-entered parts of a declaration; APM-specific source parsing is checked on the resulting manifest. */
export function validateDeclaredSource(source: string): string | undefined {
  const value = source.trim();
  if (!value) return 'Enter a marketplace source.';
  if (control(value) || value.startsWith('-')) return 'This is not a valid marketplace source.';
  if (containsUrlCredentials(value)) return 'Do not put passwords or access tokens in marketplace URLs. Use APM authentication instead.';
  if (/^\.\.?(?:[\\/]|$)/.test(value)) return 'Project marketplaces need an absolute path or a ~/ path; APM does not accept relative paths.';
  if (value.startsWith('~') && value !== '~' && !/^~[\\/]/.test(value)) return 'Use ~/path, not another user\'s home shorthand.';
  if (!isLocal(value) && /\s/.test(value)) return 'This is not a valid marketplace source.';
  return undefined;
}

export function validateDeclaredRef(source: string, ref: string): string | undefined {
  const value = ref.trim();
  if (!value) return undefined;
  if (control(value) || /\s/.test(value) || value.startsWith('-')) return 'This is not a valid Git ref.';
  if (isJsonUrl(source)) return 'marketplace.json URLs do not accept a ref.';
  if (!isLocal(source) && source.includes('#')) return 'Remove the #ref suffix from the source to set a ref.';
  return undefined;
}

function load(text: string): Document {
  const document: Document = parseDocument(text, { keepSourceTokens: true });
  if (document.errors.length) throw new Error(`apm.yml is not valid YAML: ${document.errors[0].message}`);
  if (document.contents === null || (isScalar(document.contents) && document.contents.value === null && document.contents.source === '')) {
    document.contents = new YAMLMap();
  }
  if (!isMap(document.contents)) throw new Error('apm.yml must contain a YAML mapping.');
  return document;
}

function list(document: Document, create: boolean): YAMLSeq | undefined {
  const node: unknown = document.get(KEY, true);
  if (node === undefined || node === null || (isScalar(node) && node.value === null)) {
    if (!create) return undefined;
    const sequence = document.createNode([]) as YAMLSeq;
    document.set(KEY, sequence);
    return sequence;
  }
  if (!isSeq(node)) throw new Error('The marketplaces field in apm.yml must be a list.');
  return node;
}

function findIndex(sequence: YAMLSeq | undefined, name: string): number {
  return sequence?.items.findIndex(item => isMap(item) && String((item as YAMLMap).get('name')).toLowerCase() === name.toLowerCase()) ?? -1;
}

function comments(node: unknown, includeTrailing = true): string[] {
  if (!isNode(node)) return [];
  const result: string[] = [];
  visit(node, (_key, current) => {
    if (!isNode(current)) return;
    if (current.commentBefore) result.push(current.commentBefore);
    if (current.comment && (current !== node || includeTrailing)) result.push(current.comment);
  });
  return result;
}

function retainComments(node: unknown, displaced: string[]) {
  if (isNode(node) && displaced.length) node.commentBefore = [...displaced, node.commentBefore].filter(Boolean).join('\n');
}

function requireUnanchored(node: unknown) {
  if (!isNode(node)) return;
  visit(node, (_key, current) => {
    if (isNode(current) && 'anchor' in current && current.anchor) {
      throw new Error(`Cannot safely change anchored marketplace declarations. ${ANCHOR_GUIDANCE}`);
    }
  });
}

function marketplacePair(document: Document) {
  return isMap(document.contents)
    ? document.contents.items.find(pair => pair.key === KEY || (isScalar(pair.key) && pair.key.value === KEY))
    : undefined;
}

function trailingFlowComma(root: YAMLMap): number | undefined {
  const token = root.srcToken;
  if (token?.type !== 'flow-collection') return undefined;
  const last = token.items.at(-1);
  return last && !last.key && !last.value ? last.start.find(part => part.type === 'comma')?.offset : undefined;
}

function renderedSequence(sequence: YAMLSeq, original: string, start: number, end: number, eol: string): string {
  const copy = sequence.clone();
  copy.commentBefore = undefined; copy.comment = undefined; copy.anchor = undefined; copy.tag = undefined;
  const value = new Document(copy).toString({ lineWidth: 0, verifyAliasOrder: false }).replace(/\n$/, '');
  const column = start - (original.lastIndexOf('\n', start - 1) + 1);
  return value.replace(/\n/g, `${eol}${' '.repeat(column)}`) + (original.slice(start, end).endsWith('\n') ? eol : '');
}

function save(document: Document, original: string, home: string): string {
  const previous = load(original), oldRoot = previous.contents, oldPair = marketplacePair(previous), newPair = marketplacePair(document);
  if (!isMap(oldRoot)) throw new Error('apm.yml must contain a YAML mapping.');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text: string;
  if (oldPair && newPair) {
    const old = oldPair.value, sequence = newPair.value;
    if (!isNode(old) || !old.range || !isSeq(sequence)) throw new Error('Cannot locate the marketplaces field in apm.yml.');
    if (!isSeq(old)) { requireUnanchored(old); sequence.flow = true; }
    const [start, end] = old.range;
    let value = renderedSequence(sequence, original, start, end, eol);
    if (start === end && original[start] === '#') value += ' ';
    if (start === end && original[start - 1] === ':') value = ` ${value}`;
    text = original.slice(0, start) + value + original.slice(end);
  } else if (oldPair) {
    const old = oldPair.value, key = oldPair.key;
    if (!isNode(old) || !old.range || !isScalar(key) || !key.range) throw new Error('Cannot locate the marketplaces field in apm.yml.');
    requireUnanchored(key);
    const formatComments = (values: string[], indent: string) =>
      values.flatMap(value => value.split('\n').map(line => `${indent}#${line}${eol}`)).join('');
    if (oldRoot.flow) {
      const start = key.range[0], end = old.range[1], index = oldRoot.items.indexOf(oldPair);
      const other = index > 0 ? oldPair : oldRoot.items[index + 1];
      const comma = other?.srcToken?.start.find(token => token.type === 'comma')?.offset ?? trailingFlowComma(oldRoot);
      if (oldRoot.items.length > 1 && comma === undefined) throw new Error('Cannot safely remove the marketplaces field from this flow mapping.');
      const displaced = comments(old, false);
      const replacement = displaced.length ? `${formatComments(displaced, ' ')} ` : '';
      text = original.slice(0, start) + replacement + original.slice(end);
      if (comma !== undefined) {
        const offset = comma < start ? comma : comma - (end - start) + replacement.length;
        text = text.slice(0, offset) + text.slice(offset + 1);
      }
    } else {
      const start = original.lastIndexOf('\n', key.range[0] - 1) + 1, end = old.range[2];
      const indent = original.slice(start, key.range[0]).match(/^\s*/)?.[0] ?? '';
      text = original.slice(0, start) + formatComments([...(key.comment ? [key.comment] : []), ...comments(old)], indent) + original.slice(end);
    }
  } else if (newPair && isSeq(newPair.value)) {
    const sequence = newPair.value;
    if (oldRoot.flow) {
      const last = oldRoot.items.at(-1), lastNode = last?.value ?? last?.key;
      const token = oldRoot.srcToken;
      const offset = token?.type === 'flow-collection' ? token.end.find(part => part.type === 'flow-map-end')?.offset : undefined;
      if (offset === undefined || (last && (!isNode(lastNode) || !lastNode.range))) throw new Error('Cannot safely extend this flow mapping.');
      sequence.flow = true;
      const value = renderedSequence(sequence, original, offset, offset, eol);
      const prefix = original.slice(0, offset);
      text = prefix + (/[ \t]$/.test(prefix) ? '' : ' ') + `${KEY}: ${value}` + original.slice(offset);
      if (last && isNode(lastNode) && lastNode.range && trailingFlowComma(oldRoot) === undefined) {
        const end = lastNode.range[1];
        text = text.slice(0, end) + ',' + text.slice(end);
      }
    } else {
      const offset = previous.range?.[1] ?? original.length;
      const first = oldRoot.items[0]?.key;
      const lineStart = isScalar(first) && first.range ? original.lastIndexOf('\n', first.range[0] - 1) + 1 : 0;
      const indent = isScalar(first) && first.range ? original.slice(lineStart, first.range[0]).match(/^\s*/)?.[0] ?? '' : '';
      const section = new Document();
      section.set(KEY, sequence);
      const rendered = section.toString({ lineWidth: 0 }).replace(/\n$/, '').split('\n').map(line => `${indent}${line}`).join(eol) + eol;
      const prefix = original.slice(0, offset);
      text = prefix + (prefix && !prefix.endsWith('\n') ? eol : '') + rendered + original.slice(offset);
    }
  } else throw new Error('Cannot locate the marketplaces field in apm.yml.');
  parseProjectMarketplaces(text, home);
  return text;
}

/** Returns the declared entries exactly as written, after validating the whole list. */
export function declaredMarketplaces(text: string, home: string): DeclaredMarketplace[] {
  parseProjectMarketplaces(text, home);
  const sequence = list(load(text), false);
  return (sequence?.items ?? []).map(item => {
    const entry = item as YAMLMap;
    const ref = entry.get('ref');
    return { name: String(entry.get('name')).trim(), source: String(entry.get('source')).trim(), ...(typeof ref === 'string' && ref ? { ref } : {}) };
  });
}

export function hasDeclaredMarketplace(text: string, name: string): boolean {
  return findIndex(list(load(text), false), name) >= 0;
}

/** Adds a declaration, or replaces a same-named one when `replace` is set. */
export function addDeclaredMarketplace(text: string, entry: DeclaredMarketplace, home: string, replace = false): string {
  const error = validateMarketplaceName(entry.name) ?? validateDeclaredSource(entry.source) ?? validateDeclaredRef(entry.source, entry.ref ?? '');
  if (error) throw new Error(error);
  const document = load(text);
  const sequence = list(document, true)!;
  if (sequence.anchor) throw new Error(`Cannot safely change an anchored marketplaces list. ${ANCHOR_GUIDANCE}`);
  const value = { name: entry.name, source: entry.source.trim(), ...(entry.ref?.trim() ? { ref: entry.ref.trim() } : {}) };
  const node = document.createNode(value);
  const index = findIndex(sequence, entry.name);
  if (index >= 0) {
    if (!replace) throw new Error(`apm.yml already declares a marketplace named "${entry.name}".`);
    requireUnanchored(sequence.items[index]);
    retainComments(node, comments(sequence.items[index]));
    sequence.items[index] = node;
  } else {
    sequence.items.push(node);
  }
  return save(document, text, home);
}

export function removeDeclaredMarketplace(text: string, name: string, home: string): string {
  const document = load(text);
  const sequence = list(document, false);
  const index = findIndex(sequence, name);
  if (index < 0) throw new Error(`apm.yml does not declare a marketplace named "${name}".`);
  if (sequence!.anchor) throw new Error(`Cannot safely change an anchored marketplaces list. ${ANCHOR_GUIDANCE}`);
  const removed = sequence!.items[index];
  requireUnanchored(removed);
  const displaced = comments(removed);
  sequence!.items.splice(index, 1);
  if (!sequence!.items.length) document.delete(KEY);
  else retainComments(sequence!.items[Math.min(index, sequence!.items.length - 1)], displaced);
  return save(document, text, home);
}

/** Sets or clears (`ref` empty) the ref of a declaration. */
export function setDeclaredMarketplaceRef(text: string, name: string, ref: string, home: string): string {
  const document = load(text);
  const sequence = list(document, false);
  const index = findIndex(sequence, name);
  if (index < 0) throw new Error(`apm.yml does not declare a marketplace named "${name}".`);
  if (sequence!.anchor) throw new Error(`Cannot safely change an anchored marketplaces list. ${ANCHOR_GUIDANCE}`);
  const entry = sequence!.items[index] as YAMLMap;
  if (entry.anchor) throw new Error(`Cannot safely change an anchored marketplace declaration. ${ANCHOR_GUIDANCE}`);
  const sourceNode: unknown = entry.get('source', true);
  if (!isScalar(sourceNode) || typeof sourceNode.value !== 'string') throw new Error(`Marketplace "${name}" has no valid source.`);
  const current = splitDeclaredMarketplaceRef(sourceNode.value);
  const error = validateDeclaredRef(current.source, ref);
  if (error) throw new Error(error);
  if (current.ref !== undefined) { requireUnanchored(sourceNode); sourceNode.value = current.source; }
  const refPair = entry.items.find(pair => isScalar(pair.key) && pair.key.value === 'ref');
  if (refPair) {
    requireUnanchored(refPair.key); requireUnanchored(refPair.value);
    if (!ref.trim()) entry.comment = [entry.comment, ...comments(refPair.key), ...comments(refPair.value)].filter(Boolean).join('\n') || undefined;
  }
  if (ref.trim()) entry.set('ref', ref.trim());
  else entry.delete('ref');
  return save(document, text, home);
}

/** Zero-based character offset of a declaration, for revealing it in an editor. */
export function declaredMarketplaceOffset(text: string, name: string): number | undefined {
  const sequence = list(load(text), false);
  const index = findIndex(sequence, name);
  return index < 0 ? undefined : (sequence!.items[index] as YAMLMap).range?.[0];
}
