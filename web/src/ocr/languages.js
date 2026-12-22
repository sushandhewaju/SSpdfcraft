/**
 * OCR language configuration.
 *
 * To add another language (for example, Nepali):
 * 1. Place `<code >.traineddata.gz` (from tessdata_fast) in `web/src/assets/ocr/`.
 * 2. Add an entry to `OCR_LANGUAGES` below.
 */
export const OCR_LANGUAGES = [
  {
    code: 'eng',
    label: 'English',
    traineddataFile: 'eng.traineddata.gz',
  },
];

export const DEFAULT_OCR_LANGUAGE = OCR_LANGUAGES[0].code;

export function getOcrLanguage(code) {
  return OCR_LANGUAGES.find((l) => l.code === code) || OCR_LANGUAGES[0];
}
