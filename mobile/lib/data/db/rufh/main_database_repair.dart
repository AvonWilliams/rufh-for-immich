import 'package:drift_sqlite_async/drift_sqlite_async.dart';
import 'package:immich_mobile/data/db/main/database.dart' show openSqliteConnection;
import 'package:immich_mobile/data/db/rufh/database.dart';
import 'package:sqlite_async/sqlite_async.dart';

/// The statements the repair runs on Immich's database before Drift opens it.
abstract interface class MainDatabaseSql {
  Future<List<Map<String, Object?>>> select(String sql);

  Future<void> execute(String sql);

  /// Runs [body] in one write transaction, which every other connection to the database waits for.
  Future<void> transaction(Future<void> Function(MainDatabaseSql tx) body);
}

const _table = 'rufh_upload_entity';
// The highest Immich schema version without the fork's table: the fork's v3 app numbered its own steps 36 and 37.
const _immichVersionWithoutTable = 35;
const _forkVersions = {36, 37};

/// The fork's v3 app kept its resumable-upload table in Immich's database (immich.sqlite) and numbered its own
/// migration steps 36 and 37 there, the numbers Immich v4 took for its own columns. Run on Immich's database before
/// Drift opens it, this moves the fork's rows to the fork's database, drops the table, removes the capability cache
/// the v3 app kept under store id 142 (only when it holds that capability), and sets a database the fork moved to 36
/// or 37 back to 35, the schema it has without the table, so that Drift then runs Immich's own 36 and 37 steps on it.
/// A database without the table is not touched, so this runs once.
Future<void> moveRufhTableOutOfMainDatabase(MainDatabaseSql main, RufhDrift rufh) async {
  if (!await _hasTable(main)) {
    return;
  }

  // The rows first, into the fork's own database. A crash before the drop below leaves them in both, and the next
  // start copies them again over the same keys.
  final rows = await main.select('SELECT * FROM $_table');
  final columns = (await rufh.customSelect("SELECT name FROM pragma_table_info('$_table')").get())
      .map((row) => row.read<String>('name'))
      .toSet();
  for (final row in rows) {
    final names = row.keys.where(columns.contains).toList();
    await rufh.customStatement(
      'INSERT OR REPLACE INTO $_table (${names.map((name) => '"$name"').join(', ')}) '
      'VALUES (${List.filled(names.length, '?').join(', ')})',
      [for (final name in names) row[name]],
    );
  }

  // The app opens this database from more than one isolate. The check, the drop and the version move are one write
  // transaction, so a second isolate that started the repair at the same time finds the table gone and stops here.
  await main.transaction((tx) async {
    if (!await _hasTable(tx)) {
      return;
    }
    final version = ((await tx.select('PRAGMA user_version')).first.values.first as int?) ?? 0;
    await tx.execute('DROP TABLE $_table');
    await tx.execute("DELETE FROM store_entity WHERE id = 142 AND string_value LIKE '{\"mode\":%'");
    if (_forkVersions.contains(version)) {
      await tx.execute('PRAGMA user_version = $_immichVersionWithoutTable');
    }
  });
}

Future<bool> _hasTable(MainDatabaseSql db) async =>
    (await db.select("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '$_table'")).isNotEmpty;

/// [moveRufhTableOutOfMainDatabase] on the app's own databases.
Future<void> repairMainDatabaseForRufh(SqliteConnection main) async {
  final rufh = RufhDrift(SqliteAsyncDriftConnection(await openSqliteConnection(name: RufhDrift.name)));
  try {
    await moveRufhTableOutOfMainDatabase(_SqliteAsyncMain(main), rufh);
  } finally {
    await rufh.close();
  }
}

class _SqliteAsyncMain implements MainDatabaseSql {
  const _SqliteAsyncMain(this._db);

  final SqliteWriteContext _db;

  @override
  Future<List<Map<String, Object?>>> select(String sql) async =>
      (await _db.getAll(sql)).map((row) => Map<String, Object?>.of(row)).toList();

  @override
  Future<void> execute(String sql) => _db.execute(sql);

  @override
  Future<void> transaction(Future<void> Function(MainDatabaseSql tx) body) {
    final db = _db;
    if (db is! SqliteConnection) {
      return body(this);
    }
    return db.writeTransaction((tx) => body(_SqliteAsyncMain(tx)));
  }
}
