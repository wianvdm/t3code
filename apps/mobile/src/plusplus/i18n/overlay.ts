// Required on demand: Metro runs every statically imported module at startup. English is the source text.
const CATALOGS: Readonly<Record<string, () => object>> = {
  es: () => require("./translations/es.json"),
  zh: () => require("./translations/zh.json"),
  "pt-BR": () => require("./translations/pt-BR.json"),
  fr: () => require("./translations/fr.json"),
  de: () => require("./translations/de.json"),
  ja: () => require("./translations/ja.json"),
  ko: () => require("./translations/ko.json"),
  pl: () => require("./translations/pl.json"),
  ru: () => require("./translations/ru.json"),
  sv: () => require("./translations/sv.json"),
};

export function withPlusplusOverlay(upstream: object, locale: string): object {
  return Object.assign({}, upstream, CATALOGS[locale]?.() ?? {});
}
