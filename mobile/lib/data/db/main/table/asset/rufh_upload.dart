import 'package:drift/drift.dart';
import 'package:immich_mobile/data/db/main/table/local/asset.dart';
import 'package:immich_mobile/data/db/util/datetime_clamp_type.dart';
import 'package:immich_mobile/data/db/util/defaults_mixin.dart';

/// Persists the resumable-upload (RUFH) state for one in-flight upload per
/// local asset. Keyed on [localAssetId]; a retry upserts the same row.
class RufhUploadEntity extends Table with DriftDefaultsMixin {
  const RufhUploadEntity();

  TextColumn get localAssetId => text().references(LocalAssetEntity, #id, onDelete: KeyAction.cascade)();

  TextColumn get server => text()();

  TextColumn get uploadUrl => text()();

  IntColumn get uploadLength => integer()();

  TextColumn get checksum => text()();

  DateTimeColumn get sourceModifiedAt => customType(clampedDateTime)();

  TextColumn get livePhotoPairId => text().nullable()();

  DateTimeColumn get createdAt => customType(clampedDateTime)();

  @override
  Set<Column> get primaryKey => {localAssetId};
}
