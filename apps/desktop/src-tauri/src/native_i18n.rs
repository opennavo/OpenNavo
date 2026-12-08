use crate::{AppError, model::Locale};
use std::{collections::HashMap, sync::OnceLock};

fn locale_slot(locale: Locale) -> usize {
    match locale {
        Locale::ZhCn => 0,
        Locale::EnUs => 1,
        Locale::JaJp => 2,
        Locale::EsEs => 3,
        Locale::PtBr => 4,
        Locale::RuRu => 5,
        Locale::DeDe => 6,
        Locale::FrFr => 7,
        Locale::ItIt => 8,
        Locale::ZhHant => 9,
    }
}

pub fn text(locale: Locale, key: &str) -> Result<String, AppError> {
    static PARSED: [OnceLock<HashMap<String, String>>; 10] = [
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
        OnceLock::new(),
    ];
    let slot = &PARSED[locale_slot(locale)];
    if let Some(values) = slot.get() {
        return values
            .get(key)
            .cloned()
            .ok_or_else(|| AppError::new("E_UNKNOWN", "native_translation"));
    }
    let data = match locale {
        Locale::ZhCn => include_str!("../resources/locales/zh-CN.json"),
        Locale::EnUs => include_str!("../resources/locales/en-US.json"),
        Locale::JaJp => include_str!("../resources/locales/ja-JP.json"),
        Locale::EsEs => include_str!("../resources/locales/es-ES.json"),
        Locale::PtBr => include_str!("../resources/locales/pt-BR.json"),
        Locale::RuRu => include_str!("../resources/locales/ru-RU.json"),
        Locale::DeDe => include_str!("../resources/locales/de-DE.json"),
        Locale::FrFr => include_str!("../resources/locales/fr-FR.json"),
        Locale::ItIt => include_str!("../resources/locales/it-IT.json"),
        Locale::ZhHant => include_str!("../resources/locales/zh-Hant.json"),
    };
    let values: HashMap<String, String> = serde_json::from_str(data)?;
    let _ = slot.set(values);
    slot.get()
        .and_then(|map| map.get(key).cloned())
        .ok_or_else(|| AppError::new("E_UNKNOWN", "native_translation"))
}

pub fn plural_index(locale: Locale, count: u32) -> usize {
    match locale {
        Locale::ZhCn | Locale::ZhHant | Locale::JaJp => 0,
        Locale::EnUs | Locale::EsEs | Locale::DeDe | Locale::ItIt => usize::from(count != 1),
        // French, like Brazilian Portuguese, uses the singular for 0 and 1.
        Locale::PtBr | Locale::FrFr => usize::from(count > 1),
        Locale::RuRu => {
            if count % 10 == 1 && count % 100 != 11 {
                0
            } else if (2..=4).contains(&(count % 10)) && !(12..=14).contains(&(count % 100)) {
                1
            } else {
                2
            }
        }
    }
}
pub fn plural(locale: Locale, key: &str, count: u32) -> Result<String, AppError> {
    let value = text(locale, key)?;
    value
        .split('|')
        .nth(plural_index(locale, count))
        .map(|s| s.trim().replace("{count}", &count.to_string()))
        .ok_or_else(|| AppError::new("E_UNKNOWN", "native_plural"))
}
