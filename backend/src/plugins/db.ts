import fp from "fastify-plugin"
import Database from "better-sqlite3"
import path from "path"

declare module "fastify" {
    interface FastifyInstance {
        db: Database.Database
    }
}

const initializeSchema = (db: Database.Database) => {
    db.exec(`
        CREATE TABLE IF NOT EXISTS library_root (
            id TEXT PRIMARY KEY,
            path TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS search_preset (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            params_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS library_item (
            id TEXT PRIMARY KEY,
            media_file_id TEXT NOT NULL UNIQUE,
            library_root_id TEXT,
            root_path TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            video_path TEXT NOT NULL UNIQUE,
            filename TEXT NOT NULL,
            title TEXT,
            code TEXT,
            studio TEXT,
            actresses TEXT NOT NULL DEFAULT '[]',
            actress_text TEXT NOT NULL DEFAULT '',
            tags TEXT NOT NULL DEFAULT '[]',
            tag_text TEXT NOT NULL DEFAULT '',
            plot TEXT,
            year INTEGER,
            runtime_minutes INTEGER,
            thumbnail_path TEXT,
            nfo_path TEXT,
            metadata_status TEXT NOT NULL DEFAULT 'missing',
            is_manually_edited INTEGER NOT NULL DEFAULT 0,
            edited_fields TEXT NOT NULL DEFAULT '[]',
            metadata_source TEXT,
            manual_edited_at TEXT,
            is_excluded INTEGER NOT NULL DEFAULT 0,
            excluded_reason TEXT,
            search_text TEXT NOT NULL DEFAULT '',
            is_available INTEGER NOT NULL DEFAULT 1,
            file_size INTEGER,
            modified_at INTEGER,
            last_scanned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(library_root_id) REFERENCES library_root (id)
        );

        CREATE TABLE IF NOT EXISTS watch_stats (
            item_id TEXT PRIMARY KEY,
            position_seconds REAL NOT NULL,
            watched_seconds REAL NOT NULL,
            completions INTEGER NOT NULL,
            last_watched_at TEXT NOT NULL,
            FOREIGN KEY(item_id) REFERENCES library_item(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS metadata_change_log (
            id TEXT PRIMARY KEY,
            item_id TEXT,
            scope TEXT NOT NULL DEFAULT 'item',
            field TEXT NOT NULL,
            action TEXT NOT NULL,
            old_value TEXT,
            new_value TEXT,
            source TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE INDEX IF NOT EXISTS idx_metadata_change_log_item
            ON metadata_change_log (item_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS metadata_provider_cache (
            code TEXT NOT NULL,
            provider TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (code, provider)
        );

        CREATE INDEX IF NOT EXISTS idx_library_item_code
            ON library_item (code);

        CREATE INDEX IF NOT EXISTS idx_library_item_metadata_status
            ON library_item (metadata_status);

        CREATE INDEX IF NOT EXISTS idx_library_item_root_path
            ON library_item (root_path);

        CREATE INDEX IF NOT EXISTS idx_library_item_search_text
            ON library_item (search_text);
    `)

    const foreignKeys = db
        .prepare(`PRAGMA foreign_key_list(library_item)`)
        .all() as Array<{ table: string }>

    const stillLinkedToLegacyMedia = foreignKeys.some(
        (foreignKey) => foreignKey.table === "media_file"
    )

    if (stillLinkedToLegacyMedia) {
        db.exec(`
            DROP TABLE IF EXISTS library_item_migrated;

            CREATE TABLE library_item_migrated (
                id TEXT PRIMARY KEY,
                media_file_id TEXT NOT NULL UNIQUE,
                library_root_id TEXT,
                root_path TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                video_path TEXT NOT NULL UNIQUE,
                filename TEXT NOT NULL,
                title TEXT,
                code TEXT,
                studio TEXT,
                actresses TEXT NOT NULL DEFAULT '[]',
                actress_text TEXT NOT NULL DEFAULT '',
                tags TEXT NOT NULL DEFAULT '[]',
                tag_text TEXT NOT NULL DEFAULT '',
                plot TEXT,
                year INTEGER,
                runtime_minutes INTEGER,
                thumbnail_path TEXT,
                nfo_path TEXT,
                metadata_status TEXT NOT NULL DEFAULT 'missing',
                search_text TEXT NOT NULL DEFAULT '',
                is_available INTEGER NOT NULL DEFAULT 1,
                file_size INTEGER,
                modified_at INTEGER,
                last_scanned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(library_root_id) REFERENCES library_root (id)
            );

            INSERT INTO library_item_migrated (
                id,
                media_file_id,
                library_root_id,
                root_path,
                relative_path,
                video_path,
                filename,
                title,
                code,
                studio,
                actresses,
                actress_text,
                tags,
                tag_text,
                plot,
                year,
                runtime_minutes,
                thumbnail_path,
                nfo_path,
                metadata_status,
                search_text,
                is_available,
                file_size,
                modified_at,
                last_scanned_at,
                created_at,
                updated_at
            )
            SELECT
                id,
                media_file_id,
                library_root_id,
                root_path,
                relative_path,
                video_path,
                filename,
                title,
                code,
                studio,
                actresses,
                actress_text,
                tags,
                tag_text,
                plot,
                year,
                runtime_minutes,
                thumbnail_path,
                nfo_path,
                metadata_status,
                search_text,
                is_available,
                file_size,
                modified_at,
                last_scanned_at,
                created_at,
                updated_at
            FROM library_item;

            DROP TABLE library_item;
            ALTER TABLE library_item_migrated RENAME TO library_item;

            CREATE INDEX IF NOT EXISTS idx_library_item_code
                ON library_item (code);

            CREATE INDEX IF NOT EXISTS idx_library_item_metadata_status
                ON library_item (metadata_status);

            CREATE INDEX IF NOT EXISTS idx_library_item_root_path
                ON library_item (root_path);

            CREATE INDEX IF NOT EXISTS idx_library_item_search_text
                ON library_item (search_text);
        `)
    }

    // Column additions run last so every upgrade path ends on the same schema,
    // including databases that were just rebuilt to detach the legacy media_file FK.
    const columns = db
        .prepare(`PRAGMA table_info(library_item)`)
        .all() as Array<{ name: string }>

    const columnNames = new Set(columns.map((column) => column.name))

    const addColumn = (name: string, definition: string) => {
        if (columnNames.has(name)) {
            return
        }

        db.exec(`ALTER TABLE library_item ADD COLUMN ${name} ${definition};`)
        columnNames.add(name)
    }

    addColumn("library_root_id", "TEXT")

    // Manual edits are stored in the database rather than written back to .nfo
    // files, and these two columns are what keep a later scan from overwriting
    // them: is_manually_edited marks the row, edited_fields lists the fields the
    // user owns.
    addColumn("is_manually_edited", "INTEGER NOT NULL DEFAULT 0")
    addColumn("edited_fields", "TEXT NOT NULL DEFAULT '[]'")
    addColumn("metadata_source", "TEXT")
    addColumn("manual_edited_at", "TEXT")

    // is_excluded keeps videos that are not part of the JAV library out of
    // searches, lookups, and bulk operations without deleting their rows.
    addColumn("is_excluded", "INTEGER NOT NULL DEFAULT 0")
    addColumn("excluded_reason", "TEXT")

    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_library_item_excluded
            ON library_item (is_excluded);
    `)
}

export default fp(async (fastify) => {
    const dbPath = path.resolve(process.cwd(), "mediahub.db")
    const db = new Database(dbPath)
    initializeSchema(db)
    fastify.decorate("db", db)
})
