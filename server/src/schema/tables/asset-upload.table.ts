import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  PrimaryGeneratedColumn,
  Table,
  Unique,
  UpdateDateColumn,
  type Generated,
  type Int8,
  type Timestamp,
} from '@immich/sql-tools';
import { UpdateIdColumn, UpdatedAtTrigger } from 'src/decorators.js';
import { AssetVisibility } from 'src/enum.js';
import { asset_visibility_enum } from 'src/schema/enums.js';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { ASSET_UPLOAD_CHECKSUM_CONSTRAINT } from 'src/utils/database.js';

// RUFH-FIX [step 15]: one row per unfinished resumable upload. The row holds what is needed to create the asset and
// becomes an `asset` row only when the upload is complete and verified.
// Why: standard apps, web and CLI treat any `asset` row as a finished upload (duplicate check, sync, search, original
// download), so an unfinished upload must not be in `asset` at all.
// Options that were considered and not taken:
// - keep the unfinished upload as an `asset` row with `status = partial` and add a status filter to every query and
//   event that lists assets (the original PR; also item S5 of the build-plan document)
// - a standard upload of the same file replaces the partial row, or completes it in place
// - hide partial rows from the duplicate checks and answer 409 "upload in progress"
// - leave partial rows out of the unique checksum index
// - count a partial row as a duplicate only while it was recently active
// - only shorten the cleanup window and document the behaviour
// The final design is mertalev's decision.
@Table('asset_upload')
@UpdatedAtTrigger('asset_upload_updatedAt')
// One unfinished upload per user and file
@Unique({ name: ASSET_UPLOAD_CHECKSUM_CONSTRAINT, columns: ['ownerId', 'checksum'] })
export class AssetUploadTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  // no index of its own: the unique constraint above starts with this column
  @ForeignKeyColumn(() => UserTable, { onDelete: 'CASCADE', onUpdate: 'CASCADE', nullable: false, index: false })
  ownerId!: string;

  @Column({ type: 'bytea' })
  checksum!: Buffer; // sha1 checksum

  @Column({ type: 'bigint' })
  size!: Int8;

  @Column()
  path!: string;

  @Column()
  originalFileName!: string;

  @Column({ type: 'timestamp with time zone' })
  fileCreatedAt!: Timestamp;

  @Column({ type: 'timestamp with time zone' })
  fileModifiedAt!: Timestamp;

  @Column({ type: 'boolean', default: false })
  isFavorite!: Generated<boolean>;

  // not a foreign key: the video may itself still be an unfinished upload
  @Column({ type: 'uuid', nullable: true })
  livePhotoVideoId!: string | null;

  @Column({ nullable: true })
  iCloudId!: string | null;

  // RUFH-FIX [step 144]: the metadata items the start carried, held until the asset exists (issue #69). Same shape as
  // the legacy `POST /assets` `metadata` field, so the completion writes them with the same upsert. Nullable: an
  // upload without items stores nothing, and the completion then writes nothing.
  @Column({ type: 'jsonb', nullable: true })
  metadata!: { key: string; value: Record<string, unknown> }[] | null;

  // RUFH-FIX step 64: the visibility the asset is created with, as sent by the client (issue #78). Same type and
  // default as `asset.visibility`, so a client that sends none gets the timeline, as before.
  @Column({ enum: asset_visibility_enum, default: AssetVisibility.Timeline })
  visibility!: Generated<AssetVisibility>;

  // RUFH-FIX [step 113]: the shared link that started the upload (issue #112, fix (a)). `SET NULL`, not `CASCADE`: a
  // cascade would drop the row without releasing its reservation or deleting its file, and `RESTRICT` would block the
  // deletion of a link. `startedByLink` keeps the fact after the link is gone, so the cleanup can find and cancel it.
  @ForeignKeyColumn(() => SharedLinkTable, { onDelete: 'SET NULL', onUpdate: 'CASCADE', nullable: true, index: true })
  sharedLinkId!: string | null;

  @Column({ type: 'boolean', default: false })
  startedByLink!: Generated<boolean>;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @UpdateDateColumn()
  updatedAt!: Generated<Timestamp>;

  // RUFH-FIX [step 20]: nothing reads this column (the table is not synced to clients). It is here because the
  // `updated_at()` function behind the trigger above writes it, and without it every UPDATE on the table fails.
  @UpdateIdColumn()
  updateId!: Generated<string>;
}
