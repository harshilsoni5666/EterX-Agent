'use strict';

const { MODELS: WHISPER_MODELS, LANGUAGES: WHISPER_LANGUAGES, DEFAULT_MODEL: MULTILINGUAL_DEFAULT_MODEL, getModel: getWhisperModel } = require('./whisper-config');
const TRANSCRIBE_MODELS = require('./transcribe-models.json');

const DEFAULT_MODEL = 'parakeet-unified-en-0.6b';
const LANGUAGES = { ...WHISPER_LANGUAGES, ga: 'Irish' };
const DEFAULT_MODELS = { auto: DEFAULT_MODEL, en: DEFAULT_MODEL, ga: 'fun-asr-mlt-nano-2512' };
const WHISPER_LANGUAGE_CODES = Object.fromEntries(Object.keys(WHISPER_LANGUAGES).map(language => [language, language]));

function normalizeLanguage(value) {
  const code = String(value || '').trim().toLowerCase().split(/[-_]/)[0];
  const language = code === 'nb' ? 'no' : code === 'fil' ? 'tl' : code;
  return Object.hasOwn(LANGUAGES, language) ? language : 'auto';
}

const MODELS = {
  ...Object.fromEntries(Object.entries(TRANSCRIBE_MODELS).map(([id, source]) => {
    const { repo, revision, languages, ...details } = source;
    const languageCodes = Object.fromEntries(languages.map(language => [normalizeLanguage(language), language]));
    // The language selector uses English when a model exposes regional variants.
    if (languages.includes('en-US')) languageCodes.en = 'en-US';
    return [id, {
      ...details,
      id,
      languageCodes,
      engine: 'transcribe.cpp',
      precision: 'Q8',
      url: `https://huggingface.co/${repo}/resolve/${revision}/${details.file}?download=true`,
    }];
  })),
  ...Object.fromEntries(Object.keys(WHISPER_MODELS).sort((a, b) => (
    Number(b === MULTILINGUAL_DEFAULT_MODEL) - Number(a === MULTILINGUAL_DEFAULT_MODEL) || WHISPER_MODELS[a].bytes - WHISPER_MODELS[b].bytes
  )).map(id => {
    const model = getWhisperModel(id);
    return [id, { ...model, engine: 'whisper.cpp', detectsLanguage: !model.englishOnly, languageCodes: model.englishOnly ? { en: 'en' } : WHISPER_LANGUAGE_CODES }];
  })),
};

function getModel(id, language = 'auto') {
  if (typeof id === 'string' && Object.hasOwn(MODELS, id)) return MODELS[id];
  const fallback = Object.hasOwn(DEFAULT_MODELS, language) ? DEFAULT_MODELS[language] : MULTILINGUAL_DEFAULT_MODEL;
  return MODELS[fallback];
}

function getModelLanguage(model, language) {
  if (language !== 'auto') return model.languageCodes[language];
  return model.detectsLanguage ? 'auto' : model.languageCodes.en;
}

module.exports = { MODELS, LANGUAGES, DEFAULT_MODELS, MULTILINGUAL_DEFAULT_MODEL, getModel, getModelLanguage, normalizeLanguage };
