import 'package:drift/drift.dart';
import 'package:drift_sqlite_async/drift_sqlite_async.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/data/db/main/database.dart' show openSqliteConnection;
import 'package:immich_mobile/data/db/rufh/dao/rufh_upload.dart';
import 'package:immich_mobile/data/db/rufh/database.drift.dart';
import 'package:immich_mobile/data/db/rufh/table/rufh_upload.dart';
import 'package:sqlite_async/sqlite_async.dart';

/// The fork's own database (RUFH for Immich): the local state of resumable uploads. It is a file of its own,
/// immich_rufh.sqlite next to Immich's immich.sqlite, like Immich's log database, so Immich's database and its schema
/// versions stay exactly Immich's.
@DriftDatabase(tables: [RufhUploadEntity], daos: [RufhUploadRepository])
class RufhDrift extends $RufhDrift {
  RufhDrift(super.executor);

  RufhDrift.sqlite(SqliteConnection db) : super(SqliteAsyncDriftConnection(db));

  static const name = 'immich_rufh';

  @override
  int get schemaVersion => 1;
}

/// Opened on first use, in each isolate that reads it.
final rufhDriftProvider = Provider<RufhDrift>((ref) {
  final db = RufhDrift(
    DatabaseConnection.delayed(
      Future(() async => SqliteAsyncDriftConnection(await openSqliteConnection(name: RufhDrift.name))),
    ),
  );
  ref.onDispose(db.close);
  return db;
});
