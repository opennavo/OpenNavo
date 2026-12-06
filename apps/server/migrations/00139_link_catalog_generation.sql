-- +goose Up
ALTER TABLE catalog_visibility
    ADD COLUMN link_generation bigint NOT NULL DEFAULT 0;

-- +goose StatementBegin
CREATE FUNCTION bump_link_catalog_generation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    pkg_id bigint;
BEGIN
    IF TG_TABLE_NAME = 'link_apps' THEN
        IF TG_OP = 'UPDATE' AND
           (OLD.package_id, OLD.homepage, OLD.download_url, OLD.github_repo, OLD.latest, OLD.bundle_ids, OLD.team_id, OLD.pricing, OLD.notes, OLD.adopted_by_cask_at)
           IS NOT DISTINCT FROM
           (NEW.package_id, NEW.homepage, NEW.download_url, NEW.github_repo, NEW.latest, NEW.bundle_ids, NEW.team_id, NEW.pricing, NEW.notes, NEW.adopted_by_cask_at) THEN
            RETURN NEW;
        END IF;
    ELSIF TG_TABLE_NAME = 'packages' THEN
        IF TG_OP = 'UPDATE' AND
           (OLD.kind, OLD.token, OLD.full_token, OLD.tap, OLD.name, OLD.names, OLD.source_locale, OLD.desc_en, OLD.version, OLD.homepage, OLD.auto_updates, OLD.deprecated, OLD.disabled, OLD.stale_disabled, OLD.is_font, OLD.is_library, OLD.installs_30d, OLD.installs_90d, OLD.installs_365d, OLD.rank_30d, OLD.popularity, OLD.download_size, OLD.artifacts, OLD.version_changed_at, OLD.removed_at)
           IS NOT DISTINCT FROM
           (NEW.kind, NEW.token, NEW.full_token, NEW.tap, NEW.name, NEW.names, NEW.source_locale, NEW.desc_en, NEW.version, NEW.homepage, NEW.auto_updates, NEW.deprecated, NEW.disabled, NEW.stale_disabled, NEW.is_font, NEW.is_library, NEW.installs_30d, NEW.installs_90d, NEW.installs_365d, NEW.rank_30d, NEW.popularity, NEW.download_size, NEW.artifacts, NEW.version_changed_at, NEW.removed_at) THEN
            RETURN NEW;
        END IF;
    ELSIF TG_TABLE_NAME = 'package_meta' THEN
        IF TG_OP = 'UPDATE' AND
           (OLD.package_id, OLD.hidden, OLD.private, OLD.tags, OLD.accent_color, OLD.icon_asset_id, OLD.icon_url)
           IS NOT DISTINCT FROM
           (NEW.package_id, NEW.hidden, NEW.private, NEW.tags, NEW.accent_color, NEW.icon_asset_id, NEW.icon_url) THEN
            RETURN NEW;
        END IF;
        pkg_id := COALESCE(NEW.package_id, OLD.package_id);
        IF NOT EXISTS (SELECT 1 FROM packages p WHERE p.id = pkg_id AND p.kind = 'link') AND
           NOT (TG_OP = 'UPDATE' AND OLD.package_id <> NEW.package_id AND EXISTS (SELECT 1 FROM packages p WHERE p.id = OLD.package_id AND p.kind = 'link')) THEN
            RETURN COALESCE(NEW, OLD);
        END IF;
    ELSIF TG_TABLE_NAME = 'package_i18n' THEN
        IF TG_OP = 'INSERT' AND NULLIF(NEW.display_name, '') IS NULL AND NULLIF(NEW.summary, '') IS NULL THEN
            RETURN NEW;
        ELSIF TG_OP = 'DELETE' AND NULLIF(OLD.display_name, '') IS NULL AND NULLIF(OLD.summary, '') IS NULL THEN
            RETURN OLD;
        ELSIF TG_OP = 'UPDATE' AND
              (OLD.package_id, OLD.locale, NULLIF(OLD.display_name, ''), NULLIF(OLD.summary, ''))
              IS NOT DISTINCT FROM
              (NEW.package_id, NEW.locale, NULLIF(NEW.display_name, ''), NULLIF(NEW.summary, '')) THEN
            RETURN NEW;
        END IF;
        pkg_id := COALESCE(NEW.package_id, OLD.package_id);
        IF NOT EXISTS (SELECT 1 FROM packages p WHERE p.id = pkg_id AND p.kind = 'link') AND
           NOT (TG_OP = 'UPDATE' AND OLD.package_id <> NEW.package_id AND EXISTS (SELECT 1 FROM packages p WHERE p.id = OLD.package_id AND p.kind = 'link')) THEN
            RETURN COALESCE(NEW, OLD);
        END IF;
    ELSIF TG_TABLE_NAME = 'package_categories' THEN
        IF TG_OP = 'UPDATE' AND
           (OLD.package_id, OLD.category_id, OLD.is_primary)
           IS NOT DISTINCT FROM
           (NEW.package_id, NEW.category_id, NEW.is_primary) THEN
            RETURN NEW;
        END IF;
        pkg_id := COALESCE(NEW.package_id, OLD.package_id);
        IF NOT EXISTS (SELECT 1 FROM packages p WHERE p.id = pkg_id AND p.kind = 'link') AND
           NOT (TG_OP = 'UPDATE' AND OLD.package_id <> NEW.package_id AND EXISTS (SELECT 1 FROM packages p WHERE p.id = OLD.package_id AND p.kind = 'link')) THEN
            RETURN COALESCE(NEW, OLD);
        END IF;
    ELSIF TG_TABLE_NAME = 'categories' THEN
        IF TG_OP = 'UPDATE' AND (OLD.slug, OLD.sort, OLD.visible) IS NOT DISTINCT FROM (NEW.slug, NEW.sort, NEW.visible) THEN
            RETURN NEW;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM package_categories pc
            JOIN packages p ON p.id = pc.package_id
            WHERE pc.category_id = COALESCE(NEW.id, OLD.id) AND p.kind = 'link'
        ) THEN
            RETURN COALESCE(NEW, OLD);
        END IF;
    ELSIF TG_TABLE_NAME = 'assets' THEN
        IF TG_OP = 'UPDATE' AND OLD.url IS NOT DISTINCT FROM NEW.url THEN
            RETURN NEW;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM package_meta m
            JOIN packages p ON p.id = m.package_id
            WHERE m.icon_asset_id = COALESCE(NEW.id, OLD.id) AND p.kind = 'link'
        ) THEN
            RETURN COALESCE(NEW, OLD);
        END IF;
    END IF;

    UPDATE catalog_visibility SET link_generation = link_generation + 1 WHERE id = true;
    RETURN COALESCE(NEW, OLD);
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER link_catalog_links_generation
    AFTER INSERT OR UPDATE OR DELETE ON link_apps
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_packages_insert_generation
    AFTER INSERT ON packages
    FOR EACH ROW WHEN (NEW.kind = 'link')
    EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_packages_delete_generation
    AFTER DELETE ON packages
    FOR EACH ROW WHEN (OLD.kind = 'link')
    EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_packages_update_generation
    AFTER UPDATE ON packages
    FOR EACH ROW WHEN (OLD.kind = 'link' OR NEW.kind = 'link')
    EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_meta_generation
    AFTER INSERT OR UPDATE OR DELETE ON package_meta
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_i18n_generation
    AFTER INSERT OR UPDATE OR DELETE ON package_i18n
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_pkg_categories_generation
    AFTER INSERT OR UPDATE OR DELETE ON package_categories
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_categories_generation
    AFTER UPDATE OR DELETE ON categories
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

CREATE TRIGGER link_catalog_assets_generation
    AFTER UPDATE OR DELETE ON assets
    FOR EACH ROW EXECUTE FUNCTION bump_link_catalog_generation();

-- +goose Down
DROP TRIGGER link_catalog_assets_generation ON assets;
DROP TRIGGER link_catalog_categories_generation ON categories;
DROP TRIGGER link_catalog_pkg_categories_generation ON package_categories;
DROP TRIGGER link_catalog_i18n_generation ON package_i18n;
DROP TRIGGER link_catalog_meta_generation ON package_meta;
DROP TRIGGER link_catalog_packages_update_generation ON packages;
DROP TRIGGER link_catalog_packages_delete_generation ON packages;
DROP TRIGGER link_catalog_packages_insert_generation ON packages;
DROP TRIGGER link_catalog_links_generation ON link_apps;
DROP FUNCTION bump_link_catalog_generation();
ALTER TABLE catalog_visibility DROP COLUMN link_generation;
