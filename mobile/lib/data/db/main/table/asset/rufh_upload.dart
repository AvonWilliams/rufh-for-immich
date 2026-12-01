import 'package:drift/drift.dart';
import 'package:immich_mobile/data/db/util/datetime_clamp_type.dart';
import 'package:immich_mobile/data/db/util/defaults_mixin.dart';

/// Persists the resumable-upload (RUFH) state of one in-flight upload. Keyed
/// on [localAssetId], which a live photo's motion video suffixes so that it and
/// its still have a row each; a retry upserts the same row.
class RufhUploadEntity extends Table with DriftDefaultsMixin {
  const RufhUploadEntity();

  // The key is the client-side device asset id. Share-intent files use a
  // synthetic id (path hash) with no local_asset_entity row, so this is not a
  // foreign key.
  TextColumn get localAssetId => text()();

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
