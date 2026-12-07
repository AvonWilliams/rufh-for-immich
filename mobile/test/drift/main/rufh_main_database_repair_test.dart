import 'package:drift/drift.dart';
import 'package:drift/native.dart';
import 'package:drift_dev/api/migrations_native.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/rufh/database.dart';
import 'package:immich_mobile/data/db/rufh/main_database_repair.dart';
import 'package:sqlite3/common.dart';

import 'generated/schema.dart';

// The fork's v3 app kept its resumable-upload table in Immich's database and numbered its steps 36 and 37 there. Kept
// apart from Immich's own migration_test.dart, so that a rebase never has to merge the two.

// The table as the fork's v3 app created it: at 36 with a foreign key to local_asset_entity, at 37 without.
const _forkTableV37 =
    'CREATE TABLE IF NOT EXISTS "rufh_upload_entity" ("local_asset_id" TEXT NOT NULL, "server" TEXT NOT NULL, '
    '"upload_url" TEXT NOT NULL, "upload_length" INTEGER NOT NULL, "checksum" TEXT NOT NULL, '
    '"source_modified_at" TEXT NOT NULL, "live_photo_pair_id" TEXT NULL, "created_at" TEXT NOT NULL, '
    'PRIMARY KEY ("local_asset_id")) WITHOUT ROWID, STRICT;';
final _forkTableV36 = _forkTableV37.replaceFirst(
  '"local_asset_id" TEXT NOT NULL,',
  '"local_asset_id" TEXT NOT NULL REFERENCES local_asset_entity (id) ON DELETE CASCADE,',
);

const _capability = '{"mode":"rufh","maxAppendSize":104857600,"resumeRecover":true}';

class _RawMain implements MainDatabaseSql {
  const _RawMain(this._db);

  final CommonDatabase _db;

  @override
  Future<List<Map<String, Object?>>> select(String sql) async =>
      _db.select(sql).map((row) => Map<String, Object?>.of(row)).toList();

  @override
  Future<void> execute(String sql) async => _db.execute(sql);

  @override
  Future<void> transaction(Future<void> Function(MainDatabaseSql tx) body) async {
    _db.execute('BEGIN IMMEDIATE');
    try {
      await body(this);
      _db.execute('COMMIT');
    } catch (_) {
      _db.execute('ROLLBACK');
      rethrow;
    }
  }
}

// Another isolate's repair, and Drift's migration after it, run before this one's transaction starts.
class _RacingMain extends _RawMain {
  const _RacingMain(super.db, this._before);

  final Future<void> Function() _before;

  @override
  Future<void> transaction(Future<void> Function(MainDatabaseSql tx) body) async {
    await _before();
    return super.transaction(body);
  }
}

void main() {
  driftRuntimeOptions.dontWarnAboutMultipleDatabases = true;
  late SchemaVerifier verifier;
  late RufhDrift rufh;

  setUpAll(() {
    verifier = SchemaVerifier(GeneratedHelper());
  });

  setUp(() {
    rufh = RufhDrift(NativeDatabase.memory());
  });

  tearDown(() async {
    await rufh.close();
  });

  // Immich's v35 database plus what the fork's v3 app added at [version].
  Future<InitializedSchema> forkDatabase(int version, {String store = _capability}) async {
    final schema = await verifier.schemaAt(35);
    schema.rawDatabase.execute(version == 36 ? _forkTableV36 : _forkTableV37);
    schema.rawDatabase.execute('''
      INSERT INTO local_asset_entity (id, name, type, created_at, updated_at) VALUES ('local-1', 'a.jpg', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO rufh_upload_entity (local_asset_id, server, upload_url, upload_length, checksum, source_modified_at, live_photo_pair_id, created_at)
        VALUES ('local-1', 'https://example.test/api', 'https://example.test/api/upload/u1', 100, 'AAAA', '2026-01-01T00:00:00.000Z', NULL, '2026-01-02T00:00:00.000Z'),
               ('local-1:livePhotoVideo', 'https://example.test/api', 'https://example.test/api/upload/u2', 50, 'BBBB', '2026-01-01T00:00:00.000Z', 'pair', '2026-01-02T00:00:00.000Z');
      INSERT INTO store_entity (id, int_value) VALUES (141, 1);
    ''');
    schema.rawDatabase.execute('INSERT INTO store_entity (id, string_value) VALUES (142, ?)', [store]);
    schema.rawDatabase.execute('PRAGMA user_version = $version');
    return schema;
  }

  Future<List<String>> movedKeys() async {
    final rows = await rufh.select(rufh.rufhUploadEntity).get();
    return rows.map((row) => row.localAssetId).toList()..sort();
  }

  for (final version in [36, 37]) {
    test('moves the fork table of a v$version database out, which leaves Immich\'s own schema', () async {
      final schema = await forkDatabase(version);

      await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);

      expect(await movedKeys(), ['local-1', 'local-1:livePhotoVideo']);
      final moved = await rufh.rufhUploadRepository.getByLocalAssetId('local-1:livePhotoVideo');
      expect(moved?.uploadUrl, 'https://example.test/api/upload/u2');
      expect(moved?.livePhotoPairId, 'pair');
      expect(schema.rawDatabase.select('PRAGMA user_version').first.values.first, 35);
      expect(schema.rawDatabase.select('SELECT id FROM store_entity ORDER BY id').map((row) => row['id']), [141]);

      // Immich's schema ends at 35 on this base, so Drift has no step to run and the result is Immich's schema 35 exactly.
      final db = Drift(schema.newConnection());
      await verifier.migrateAndValidate(db, 35);
      await db.close();
    });
  }

  test('keeps a store row 142 that is not the fork capability cache', () async {
    final schema = await forkDatabase(37, store: 'something else');

    await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);

    expect(schema.rawDatabase.select('SELECT id FROM store_entity ORDER BY id').map((row) => row['id']), [141, 142]);
  });

  test('copies again over the same keys when it runs twice', () async {
    final schema = await forkDatabase(37);
    await rufh.rufhUploadRepository.getByLocalAssetId('warm-up');
    await rufh.customStatement(
      "INSERT INTO rufh_upload_entity (local_asset_id, server, upload_url, upload_length, checksum, source_modified_at, created_at) "
      "VALUES ('local-1', 's', 'old', 1, 'C', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    );

    await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);
    await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);

    expect(await movedKeys(), ['local-1', 'local-1:livePhotoVideo']);
    expect(
      (await rufh.rufhUploadRepository.getByLocalAssetId('local-1'))?.uploadUrl,
      'https://example.test/api/upload/u1',
    );
  });

  test('changes nothing when another isolate repaired the database first', () async {
    final schema = await forkDatabase(37);
    late Drift migrated;
    final racing = _RacingMain(schema.rawDatabase, () async {
      await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);
      migrated = Drift(schema.newConnection());
      await verifier.migrateAndValidate(migrated, 35);
    });

    await moveRufhTableOutOfMainDatabase(racing, rufh);

    expect(schema.rawDatabase.select('PRAGMA user_version').first.values.first, 35);
    expect(await movedKeys(), ['local-1', 'local-1:livePhotoVideo']);
    await migrated.close();
  });

  test("leaves Immich's own database alone", () async {
    final schema = await verifier.schemaAt(35);
    schema.rawDatabase.execute('INSERT INTO store_entity (id, string_value) VALUES (142, ?)', [_capability]);

    await moveRufhTableOutOfMainDatabase(_RawMain(schema.rawDatabase), rufh);

    expect(schema.rawDatabase.select('PRAGMA user_version').first.values.first, 35);
    expect(schema.rawDatabase.select('SELECT id FROM store_entity').map((row) => row['id']), [142]);
    expect(await movedKeys(), isEmpty);
  });
}
