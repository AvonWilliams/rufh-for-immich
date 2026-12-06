import 'package:drift/drift.dart';
import 'package:immich_mobile/data/db/rufh/dao/rufh_upload.drift.dart';
import 'package:immich_mobile/data/db/rufh/database.dart';
import 'package:immich_mobile/data/db/rufh/table/rufh_upload.drift.dart';

@DriftAccessor()
class RufhUploadRepository extends DatabaseAccessor<RufhDrift> with $RufhUploadRepositoryMixin {
  RufhUploadRepository(super.attachedDatabase);

  RufhDrift get _db => attachedDatabase;

  Future<void> upsert(RufhUploadEntityCompanion companion) =>
      _db.into(_db.rufhUploadEntity).insertOnConflictUpdate(companion);

  Future<RufhUploadEntityData?> getByLocalAssetId(String localAssetId) =>
      (_db.select(_db.rufhUploadEntity)..where((row) => row.localAssetId.equals(localAssetId))).getSingleOrNull();

  /// Local asset ids holding a stored in-flight reservation (a resumable
  /// upload). The upload queue starts resumes ahead of fresh uploads, so their
  /// server slots free early.
  Future<Set<String>> getInFlightLocalAssetIds() async {
    final rows = await _db.select(_db.rufhUploadEntity).get();
    return rows.map((row) => row.localAssetId).toSet();
  }

  Future<void> deleteByLocalAssetId(String localAssetId) =>
      (_db.delete(_db.rufhUploadEntity)..where((row) => row.localAssetId.equals(localAssetId))).go();
}
