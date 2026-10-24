import 'package:drift/drift.dart';
import 'package:immich_mobile/data/db/main/dao/rufh_upload.drift.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/main/table/asset/rufh_upload.drift.dart';

@DriftAccessor()
class RufhUploadRepository extends DatabaseAccessor<Drift> with $RufhUploadRepositoryMixin {
  RufhUploadRepository(super.attachedDatabase);

  Drift get _db => attachedDatabase;

  Future<void> upsert(RufhUploadEntityCompanion companion) =>
      _db.into(_db.rufhUploadEntity).insertOnConflictUpdate(companion);

  Future<RufhUploadEntityData?> getByLocalAssetId(String localAssetId) =>
      (_db.select(_db.rufhUploadEntity)..where((row) => row.localAssetId.equals(localAssetId))).getSingleOrNull();

  /// Local asset ids holding a stored in-flight reservation (a resumable
  /// upload). Used by the A9 queue rule to order resumes ahead of fresh
  /// uploads so the server slot frees before new files start.
  Future<Set<String>> getInFlightLocalAssetIds() async {
    final rows = await _db.select(_db.rufhUploadEntity).get();
    return rows.map((row) => row.localAssetId).toSet();
  }

  Future<void> deleteByLocalAssetId(String localAssetId) =>
      (_db.delete(_db.rufhUploadEntity)..where((row) => row.localAssetId.equals(localAssetId))).go();
}
