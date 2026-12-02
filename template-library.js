import { ALL_PROMPTS } from './prompts-library.js';

export const TEMPLATE_CATEGORIES = [...new Set(ALL_PROMPTS.map(item => item.category))];
const VARIABLE_PATTERN = /\{([\p{L}][\p{L}\p{N}_ .-]{0,79})\}/gu;
const fold = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const words = value => fold(value).match(/[\p{L}\p{N}]+/gu) || [];
const SEARCH_ALIASES = {
  cv: ['resume'], reels: ['video'], reel: ['video'], shorts: ['video'],
  programming: ['coding', 'code'], debugging: ['debug', 'bug'],
  revision: ['study', 'review'], picture: ['image'], pictures: ['image']
};

export function templateVariables(text) {
  return [...new Set([...String(text).matchAll(VARIABLE_PATTERN)].map(match => match[1].trim()))];
}

export function fillTemplate(text, values) {
  return String(text).replace(VARIABLE_PATTERN, (match, name) => values.get(name.trim()) || match);
}

export function findTemplates(templates, { query = '', category = 'all', scope = 'all' } = {}) {
  const tokens = [...new Set(words(query))];
  return templates.map((item, index) => {
    if (category !== 'all' && item.category !== category) return null;
    if (scope === 'favorites' && !item.favorite) return null;
    if (scope === 'mine' && !item.custom) return null;
    const fields = [item.name, (item.tags || []).join(' '), item.description, item.category, item.prompt].map(words);
    let score = 0;
    for (const token of tokens) {
      const alternatives = [token, ...(Object.hasOwn(SEARCH_ALIASES, token) ? SEARCH_ALIASES[token] : [])];
      const field = fields.findIndex(list => list.some(word => alternatives.some(term => word === term || (term.length >= 2 && word.startsWith(term)))));
      if (field < 0) return null;
      score += [30, 16, 8, 4, 1][field];
    }
    if (tokens.length && fold(item.name).includes(fold(query).trim())) score += 50;
    return { item, score, index };
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.index - b.index).map(result => result.item);
}

export function validateTemplate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Enter a template.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!name || !prompt) throw new Error('Give the template a name and a prompt.');
  if (name.length > 120) throw new Error('Keep the template name within 120 characters.');
  if (!TEMPLATE_CATEGORIES.includes(input.category)) throw new Error('Choose a template category.');
  if (input.description != null && typeof input.description !== 'string') throw new Error('Enter a text description.');
  if (input.tags != null && (!Array.isArray(input.tags) || input.tags.some(tag => typeof tag !== 'string'))) throw new Error('Enter text tags.');
  return { name, prompt, category: input.category, description: (input.description || '').trim(),
    tags: [...new Set((input.tags || []).map(tag => tag.trim()).filter(Boolean))] };
}

export function readTemplateLibrary(value) {
  if (value == null) return { customTemplates: [], favoriteIds: [] };
  if (!value || typeof value !== 'object' || !Array.isArray(value.customTemplates) || !Array.isArray(value.favoriteIds)) {
    throw new Error('Invalid template library.');
  }
  const ids = new Set();
  const customTemplates = value.customTemplates.map(item => {
    if (typeof item?.id !== 'string' || !item.id.startsWith('custom-') || ids.has(item.id)) throw new Error('Invalid personal template ID.');
    ids.add(item.id);
    return { ...validateTemplate(item), id: item.id, revision: typeof item.revision === 'string' ? item.revision : '',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '' };
  });
  const known = new Set([...ALL_PROMPTS.map(item => item.id), ...ids]);
  if (value.favoriteIds.some(id => typeof id !== 'string')) throw new Error('Invalid template favorites.');
  return { customTemplates, favoriteIds: [...new Set(value.favoriteIds)].filter(id => known.has(id)) };
}

export function libraryCatalog(library) {
  const favorites = new Set(library.favoriteIds);
  return [...ALL_PROMPTS.map(item => ({ ...item, custom: false })),
    ...library.customTemplates.map(item => ({ ...item, custom: true }))]
    .map(item => ({ ...item, favorite: favorites.has(item.id) }));
}

// These operations run under the shared storage lock in the worker.
export function changeTemplateLibrary(current, change) {
  const next = readTemplateLibrary(current);
  if (change?.operation === 'favorite') {
    if (!libraryCatalog(next).some(item => item.id === change.id)) throw new Error('That template is no longer available.');
    if (typeof change.value !== 'boolean') throw new Error('Choose a favorite state.');
    const favorites = new Set(next.favoriteIds);
    if (change.value) favorites.add(change.id); else favorites.delete(change.id);
    next.favoriteIds = [...favorites];
    return next;
  }
  const index = next.customTemplates.findIndex(item => item.id === change?.id);
  if (change?.id && (index < 0 || next.customTemplates[index].revision !== change.expectedRevision)) {
    throw new Error('This template changed in another view. Reopen it to edit the latest version.');
  }
  if (change?.operation === 'save') {
    const template = { ...validateTemplate(change.template), id: change.id || 'custom-' + crypto.randomUUID(),
      revision: crypto.randomUUID(), updatedAt: new Date().toISOString() };
    if (index < 0) next.customTemplates.unshift(template); else next.customTemplates[index] = template;
  } else if (change?.operation === 'delete' && index >= 0) {
    next.customTemplates.splice(index, 1);
    next.favoriteIds = next.favoriteIds.filter(id => id !== change.id);
  } else throw new Error('Choose a template action.');
  return next;
}

export function mergeTemplateLibraries(existing, imported) {
  const current = readTemplateLibrary(existing);
  const incoming = readTemplateLibrary(imported);
  const byId = new Map(current.customTemplates.map(item => [item.id, item]));
  for (const item of incoming.customTemplates) {
    const collision = byId.get(item.id);
    // Keep both independently edited versions during a restore.
    if (collision && JSON.stringify(validateTemplate(collision)) !== JSON.stringify(validateTemplate(item))) {
      const id = 'custom-' + crypto.randomUUID();
      byId.set(id, { ...item, id, revision: crypto.randomUUID() });
      incoming.favoriteIds = incoming.favoriteIds.map(value => value === item.id ? id : value);
    } else if (!collision) byId.set(item.id, item);
  }
  return readTemplateLibrary({ customTemplates: [...byId.values()], favoriteIds: [...current.favoriteIds, ...incoming.favoriteIds] });
}
