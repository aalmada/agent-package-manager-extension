import { isMap, isScalar, isSeq, parseDocument, type Document, type YAMLMap, type YAMLSeq } from 'yaml';
import { containsUrlCredentials } from '../apm/redact';
import { parseProjectMarketplaces } from '../apm/manifest';

/** One `marketplaces:` entry as APM declares it in `apm.yml`: only `name`, `source`, and optional `ref`. */
export interface DeclaredMarketplace { name: string; source: string; ref?: string }

const NAME = /^[A-Za-z0-9._-]+$/;
const KEY = 'marketplaces';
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
  const document = parseDocument(text);
  if (document.errors.length) throw new Error(`apm.yml is not valid YAML: ${document.errors[0].message}`);
  if (document.contents === null) document.contents = document.createNode({}) as unknown as typeof document.contents;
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

function save(document: Document, original: string, home: string): string {
  let text = document.toString({ lineWidth: 0 });
  if (original.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
  // Reject anything APM would refuse before the file is written.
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
  const value = { name: entry.name, source: entry.source.trim(), ...(entry.ref?.trim() ? { ref: entry.ref.trim() } : {}) };
  const node = document.createNode(value);
  const index = findIndex(sequence, entry.name);
  if (index >= 0) {
    if (!replace) throw new Error(`apm.yml already declares a marketplace named "${entry.name}".`);
    sequence.items[index] = node;
  } else {
    if (!sequence.items.length) sequence.flow = false;
    sequence.items.push(node);
  }
  return save(document, text, home);
}

export function removeDeclaredMarketplace(text: string, name: string, home: string): string {
  const document = load(text);
  const sequence = list(document, false);
  const index = findIndex(sequence, name);
  if (index < 0) throw new Error(`apm.yml does not declare a marketplace named "${name}".`);
  sequence!.items.splice(index, 1);
  if (!sequence!.items.length) document.delete(KEY);
  return save(document, text, home);
}

/** Sets or clears (`ref` empty) the ref of a declaration. */
export function setDeclaredMarketplaceRef(text: string, name: string, ref: string, home: string): string {
  const document = load(text);
  const sequence = list(document, false);
  const index = findIndex(sequence, name);
  if (index < 0) throw new Error(`apm.yml does not declare a marketplace named "${name}".`);
  const entry = sequence!.items[index] as YAMLMap;
  const sourceNode: unknown = entry.get('source', true);
  if (!isScalar(sourceNode) || typeof sourceNode.value !== 'string') throw new Error(`Marketplace "${name}" has no valid source.`);
  const current = splitDeclaredMarketplaceRef(sourceNode.value);
  const error = validateDeclaredRef(current.source, ref);
  if (error) throw new Error(error);
  if (current.ref !== undefined) sourceNode.value = current.source;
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
