import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { sql, type Insertable, type Kysely, type SqlBool, type Transaction } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetMetadataKey, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetUploadTable, RufhTables } from 'src/schema/tables/asset-upload.table.js';
import {
  LEGACY_RUFH_MIGRATIONS,
  getOtherRufhObjects,
  otherRufhObjectsError,
  removeRufhSettings,
} from 'src/utils/rufh-schema.js';
import {
  UPLOAD_MAX_OPEN_PER_LINK,
  UPLOAD_MAX_OPEN_PER_USER,
  UPLOAD_MAX_RESERVED_BYTES_PER_LINK,
  UPLOAD_MAX_RESERVED_BYTES_PER_USER,
  createUploadLockLimit,
} from 'src/utils/upload-limit.js';
import { releaseUploadLockIfHeld } from 'src/utils/upload-lock.js';

// The longest a request waits for an upload lock; see `acquireUuidLock`.
const UUID_LOCK_TIMEOUT = '10s';
const POSTGRES_LOCK_NOT_AVAILABLE = '55P03';

// Whether the shared link an upload was started through can still take an upload: the link exists, has not expired
// (database clock), still allows uploads and, for an album link, its album is not deleted. A row whose link was
// deleted has `sharedLinkId` null (ON DELETE SET NULL), so nothing matches and the answer is false.
const linkUsable = sql<boolean>`exists (
  select 1
  from "shared_link"
  left join "album" on "album"."id" = "shared_link"."albumId"
  where "shared_link"."id" = "asset_upload"."sharedLinkId"
    and ("shared_link"."expiresAt" is null or "shared_link"."expiresAt" > now())
    and "shared_link"."allowUpload"
    and ("shared_link"."albumId" is null or ("album"."id" is not null and "album"."deletedAt" is null))
)`;
// An upload a guest started whose link can no longer take it. The cleanup takes such a row whatever its age, so its
// reservation is released at the next nightly run, not `maxAgeHours` after the link went away: deleting a link
// updates the row, which stamps `updatedAt` and would otherwise make it fresh again.
const revokedGuestUpload = sql<SqlBool>`("asset_upload"."startedByLink" and not ${linkUsable})`;

// Thrown inside the create transaction to roll the insert back when the quota cannot take it.
class QuotaExceeded extends Error {}

// The caps on unfinished uploads, one set per user and one per shared link.
export type UploadCaps = {
  maxOpenPerUser: number;
  maxBytesPerUser: number;
  maxOpenPerLink: number;
  maxBytesPerLink: number;
};

const DEFAULT_UPLOAD_CAPS: UploadCaps = {
  maxOpenPerUser: UPLOAD_MAX_OPEN_PER_USER,
  maxBytesPerUser: UPLOAD_MAX_RESERVED_BYTES_PER_USER,
  maxOpenPerLink: UPLOAD_MAX_OPEN_PER_LINK,
  maxBytesPerLink: UPLOAD_MAX_RESERVED_BYTES_PER_LINK,
};

// Reads and writes the `asset_upload` table, where a resumable upload lives until its last byte has arrived.
// `complete` is the only place that turns an upload into an asset: it does so in one transaction, so the asset, its
// size and its links appear together or not at all.
@Injectable()
export class AssetUploadRepository {
  private readonly limitUploadLocks = createUploadLockLimit();
  private typedDb?: Kysely<DB & RufhTables>;

  constructor(
    @InjectKysely() private kysely: Kysely<DB>,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(AssetUploadRepository.name);
  }

  // Immich's database type with the fork's table added, built on first use.
  private get db() {
    this.typedDb ??= this.kysely.withTables<RufhTables>();
    return this.typedDb;
  }

  // Reserves the full declared size against the quota when the upload starts, not when it completes, so uploads that
  // all pass an initial check cannot overrun the quota together. The conditional UPDATE increments the usage only
  // when there is room, using the database's own `quotaSizeInBytes` column (authoritative, not a stale token claim);
  // `quotaSizeInBytes IS NULL` means unlimited and the usage still increments for tracking. A failing UPDATE (0 rows)
  // means over quota: no row is written and nothing is charged. An abandoned upload holds its reservation until
  // `remove` releases it or `complete` turns it into the charge.
  // A caller cannot hold an unbounded number of unfinished uploads or bytes. The uploads the owner started and the
  // uploads guests started (through any shared link) are counted apart, each against the per-user caps, so guests
  // cannot use up the owner's own allowance: the client has no other path once it is refused. A guest's start is also
  // held to the caps of its own link. The owner row is locked first, so two starts of one owner are serialised and
  // cannot both pass the count. A second start of a file that is already being uploaded skips the caps, so it still
  // reaches the checksum constraint and is answered with the address of the existing upload, never with the cap
  // answer. The sums come back as strings, so they are compared as BigInt. A cap hit writes and charges nothing.
  async create(
    upload: Insertable<AssetUploadTable> & { id: string },
    caps: UploadCaps = DEFAULT_UPLOAD_CAPS,
  ): Promise<'created' | 'quota-exceeded' | 'too-many-unfinished-uploads'> {
    return this.db
      .transaction()
      .execute(async (tx) => {
        await tx.selectFrom('user').select('id').where('id', '=', upload.ownerId).forUpdate().executeTakeFirst();

        const duplicate = await tx
          .selectFrom('rufh.asset_upload as asset_upload')
          .select('id')
          .where('ownerId', '=', upload.ownerId)
          .where('checksum', '=', upload.checksum)
          .executeTakeFirst();
        if (!duplicate) {
          const size = BigInt(upload.size);
          const owner = await tx
            .selectFrom('rufh.asset_upload as asset_upload')
            .select((eb) => [eb.fn.countAll<string>().as('count'), eb.fn.sum<string>('size').as('bytes')])
            .where('ownerId', '=', upload.ownerId)
            .where('startedByLink', '=', upload.startedByLink === true)
            .executeTakeFirstOrThrow();
          if (
            Number(owner.count) + 1 > caps.maxOpenPerUser ||
            BigInt(owner.bytes ?? 0) + size > BigInt(caps.maxBytesPerUser)
          ) {
            return 'too-many-unfinished-uploads';
          }
          if (upload.sharedLinkId) {
            const link = await tx
              .selectFrom('rufh.asset_upload as asset_upload')
              .select((eb) => [eb.fn.countAll<string>().as('count'), eb.fn.sum<string>('size').as('bytes')])
              .where('sharedLinkId', '=', upload.sharedLinkId)
              .executeTakeFirstOrThrow();
            if (
              Number(link.count) + 1 > caps.maxOpenPerLink ||
              BigInt(link.bytes ?? 0) + size > BigInt(caps.maxBytesPerLink)
            ) {
              return 'too-many-unfinished-uploads';
            }
          }
        }

        // The row goes in before the quota is charged, so a second start of a file that is already being uploaded
        // meets the checksum constraint first and is answered with the address of the existing upload, whatever the
        // remaining quota. A failed charge rolls the insert back.
        await tx.insertInto('rufh.asset_upload').values(upload).execute();
        const charged = await tx
          .updateTable('user')
          .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${upload.size}` })
          .where('id', '=', upload.ownerId)
          .where(
            sql<SqlBool>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${upload.size} <= "quotaSizeInBytes")`,
          )
          .executeTakeFirst();
        if (Number(charged.numUpdatedRows) === 0) {
          throw new QuotaExceeded();
        }
        return 'created' as const;
      })
      .catch((error: unknown) => {
        if (error instanceof QuotaExceeded) {
          return 'quota-exceeded' as const;
        }
        throw error;
      });
  }

  // `livePhotoVideoId` is read so the completion can check the motion video before creating the asset. With
  // `sharedLinkId`, only an upload that this link started is returned, so a shared-link guest cannot read, resume,
  // cancel or truncate the owner's other uploads. Without it (the owner, the jobs), every upload of the owner is
  // reachable, including the ones a guest started.
  @GenerateSql(
    { params: [DummyValue.UUID, DummyValue.UUID] },
    { name: 'scoped to a shared link', params: [DummyValue.UUID, DummyValue.UUID, DummyValue.UUID] },
  )
  get(id: string, ownerId: string, sharedLinkId?: string) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        // `metadata` is read so the completion can write the items once the asset exists.
        .select([
          'path',
          'size',
          'checksum',
          'fileModifiedAt',
          'createdAt',
          'updatedAt',
          'livePhotoVideoId',
          'metadata',
        ])
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .$if(sharedLinkId !== undefined, (qb) => qb.where('sharedLinkId', '=', sharedLinkId!))
        .executeTakeFirst()
    );
  }

  // Staleness is checked in the database with the same clock that stamps `updatedAt`, so a clock difference between
  // the API host and the database host cannot make the job cancel a live upload. Like every mutation on this table,
  // the query is scoped to the owner, so a caller that only knows an id cannot read or act on another user's upload
  // (defense in depth; the service already checks ownership).
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.NUMBER] })
  getForCleanupJob(id: string, ownerId: string, maxAgeHours: number) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['path', 'size', 'checksum', 'fileModifiedAt'])
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        // Stale, or started by a guest whose link can no longer take it.
        .where((eb) =>
          eb.or([eb('updatedAt', '<', sql<Date>`now() - make_interval(hours => ${maxAgeHours})`), revokedGuestUpload]),
        )
        .executeTakeFirst()
    );
  }

  // The same shared-link scope as `get`.
  @GenerateSql(
    { params: [DummyValue.UUID, DummyValue.BUFFER] },
    { name: 'scoped to a shared link', params: [DummyValue.UUID, DummyValue.BUFFER, DummyValue.UUID] },
  )
  getByChecksum(ownerId: string, checksum: Buffer, sharedLinkId?: string) {
    return this.db
      .selectFrom('rufh.asset_upload as asset_upload')
      .select(['id', 'path', 'updatedAt'])
      .where('ownerId', '=', ownerId)
      .where('checksum', '=', checksum)
      .$if(sharedLinkId !== undefined, (qb) => qb.where('sharedLinkId', '=', sharedLinkId!))
      .executeTakeFirst();
  }

  // The shared link an upload was started through, and whether that link can still take an upload (see `linkUsable`).
  // The cleanup and finalise jobs complete a guest's upload only through a usable link and cancel it otherwise;
  // `startedByLink` keeps the guest origin after the link row is gone (its FK sets the id null).
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getLink(id: string, ownerId: string) {
    return this.db
      .selectFrom('rufh.asset_upload as asset_upload')
      .leftJoin('shared_link', 'shared_link.id', 'asset_upload.sharedLinkId')
      .select([
        'asset_upload.sharedLinkId',
        'asset_upload.startedByLink',
        'shared_link.albumId',
        linkUsable.as('linkUsable'),
      ])
      .where('asset_upload.id', '=', id)
      .where('asset_upload.ownerId', '=', ownerId)
      .executeTakeFirst();
  }

  // `originalPath` is where the service has moved the file for the asset.
  @GenerateSql({
    params: [
      DummyValue.UUID,
      AssetType.Image,
      DummyValue.UUID,
      { albumId: DummyValue.UUID, id: DummyValue.UUID },
      DummyValue.STRING,
    ],
  })
  complete(
    id: string,
    type: AssetType,
    ownerId: string,
    sharedLink: { albumId?: string | null; id: string } | undefined,
    originalPath: string,
  ) {
    return this.db.transaction().execute(async (tx) => {
      // Deleting the row first makes a second call create nothing; scoped to the owner. A second call returns the asset
      // the first one created, so a retry after a commit whose reply was lost still sees the completion.
      const upload = await tx
        .deleteFrom('rufh.asset_upload as asset_upload')
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .returningAll()
        .executeTakeFirst();
      if (!upload) {
        return this.getCompleted(id, ownerId, originalPath, tx);
      }

      // The motion video must already exist for a live photo to link. When the photo completes first (video still
      // uploading), the completion is rejected before it gets here (AssetUploadService.onComplete throws, like
      // asset.util `onBeforeLink` in the multipart path), so the video is missing here only when it was deleted after
      // that check; the still is then stored without it.
      // Like asset.util `onBeforeLink`, the owner's video is linked whatever its visibility but hidden only when it is
      // on the timeline; the caller announces that hide with AssetHide after the commit.
      const motionAsset = upload.livePhotoVideoId
        ? await tx
            .selectFrom('asset')
            .select(['id', 'visibility'])
            .where('id', '=', upload.livePhotoVideoId)
            .where('type', '=', sql.lit(AssetType.Video))
            .where('ownerId', '=', upload.ownerId)
            .executeTakeFirst()
        : undefined;
      const livePhotoVideoHidden = motionAsset?.visibility === AssetVisibility.Timeline;
      if (livePhotoVideoHidden) {
        await tx
          .updateTable('asset')
          .set({ visibility: AssetVisibility.Hidden })
          .where('id', '=', motionAsset.id)
          .execute();
      }

      const asset = await tx
        .insertInto('asset')
        .values({
          id,
          ownerId: upload.ownerId,
          libraryId: null,
          checksum: upload.checksum,
          checksumAlgorithm: ChecksumAlgorithm.sha1File,
          originalPath,
          originalFileName: upload.originalFileName,
          fileCreatedAt: upload.fileCreatedAt,
          fileModifiedAt: upload.fileModifiedAt,
          localDateTime: upload.fileCreatedAt,
          type,
          isFavorite: upload.isFavorite,
          livePhotoVideoId: motionAsset?.id ?? null,
          // Like the legacy upload, created with the visibility the client sent.
          visibility: upload.visibility,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await tx.insertInto('asset_exif').values({ assetId: id, fileSizeInByte: upload.size }).execute();

      // The derived `{iCloudId}` entry is written only when the client sent no `mobile-app` item of its own. A client
      // item wins whole and is never merged with this one; the service writes it after the commit, with the legacy
      // upsert.
      const clientMobileApp = (upload.metadata ?? []).some((item) => item.key === AssetMetadataKey.MobileApp);
      if (upload.iCloudId && !clientMobileApp) {
        await tx
          .insertInto('asset_metadata')
          .values({ assetId: id, key: AssetMetadataKey.MobileApp, value: { iCloudId: upload.iCloudId } })
          .execute();
      }

      if (sharedLink?.albumId) {
        await tx
          .insertInto('album_asset')
          .values({ albumId: sharedLink.albumId, assetId: id })
          .onConflict((oc) => oc.doNothing())
          .execute();
      } else if (sharedLink) {
        await tx
          .insertInto('shared_link_asset')
          .values({ sharedLinkId: sharedLink.id, assetId: id })
          .onConflict((oc) => oc.doNothing())
          .execute();
      }

      // The quota was already reserved when the upload started (see `create`), so nothing is charged here: charging
      // again would double-count. The reservation made at start is the charge.

      return { ...asset, livePhotoVideoHidden };
    });
  }

  // The asset a completion created at `originalPath`, as `complete` returns it. The motion video counts as hidden by
  // the completion when it is hidden now, so announcing the hide again is the worst case.
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.STRING] })
  async getCompleted(id: string, ownerId: string, originalPath: string, db: Kysely<DB & RufhTables> = this.db) {
    const asset = await db
      .selectFrom('asset')
      .selectAll()
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('originalPath', '=', originalPath)
      .executeTakeFirst();
    if (!asset) {
      return;
    }
    const motion = asset.livePhotoVideoId
      ? await db.selectFrom('asset').select('visibility').where('id', '=', asset.livePhotoVideoId).executeTakeFirst()
      : undefined;
    return { ...asset, livePhotoVideoHidden: motion?.visibility === AssetVisibility.Hidden };
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async remove(id: string, ownerId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      // Releases the reservation made at create, atomically with the delete. A no-op delete (no such row) must not
      // touch the quota. Never below zero: a sync that raced the create may not hold this reservation.
      const deleted = await tx
        .deleteFrom('rufh.asset_upload as asset_upload')
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .returning('size')
        .executeTakeFirst();
      if (!deleted) {
        return;
      }
      await this.releaseQuota(deleted.size, ownerId, tx);
    });
  }

  async releaseQuota(size: number, ownerId: string, db: Kysely<DB> | Transaction<DB> = this.kysely): Promise<void> {
    await db
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`greatest("quotaUsageInBytes" - ${size}, 0)` })
      .where('id', '=', ownerId)
      .execute();
  }

  // Points the upload at the new place of its file (see AssetUploadBootstrapService).
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.STRING] })
  async setPath(id: string, ownerId: string, path: string): Promise<void> {
    await this.db
      .updateTable('rufh.asset_upload as asset_upload')
      .set({ path })
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .execute();
  }

  // The finished files that Immich's tables place under `folder` (a path ending in a separator): asset originals, and
  // the files of `asset_file`, such as a sidecar written next to its original. See AssetUploadBootstrapService.
  @GenerateSql({ params: [DummyValue.STRING] })
  async getFilesInFolder(folder: string) {
    const originals = await this.db
      .selectFrom('asset')
      .select(['id', 'originalPath as path'])
      .where(sql<boolean>`starts_with("originalPath", ${folder})`)
      .execute();
    const files = await this.db
      .selectFrom('asset_file')
      .select(['id', 'path'])
      .where(sql<boolean>`starts_with("path", ${folder})`)
      .execute();
    return [
      ...originals.map((file) => ({ table: 'asset' as const, ...file })),
      ...files.map((file) => ({ table: 'asset_file' as const, ...file })),
    ];
  }

  // Points a finished file at its new place, only while its row still names the old one; false when it does not.
  @GenerateSql({ params: ['asset', DummyValue.UUID, DummyValue.STRING, DummyValue.STRING] })
  async setFilePath(table: 'asset' | 'asset_file', id: string, from: string, to: string): Promise<boolean> {
    const result =
      table === 'asset'
        ? await this.db
            .updateTable('asset')
            .set({ originalPath: to })
            .where('id', '=', id)
            .where('originalPath', '=', from)
            .executeTakeFirst()
        : await this.db
            .updateTable('asset_file')
            .set({ path: to })
            .where('id', '=', id)
            .where('path', '=', from)
            .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  // Whether an asset, or a file of one, uses the path. The purge never deletes such a file.
  @GenerateSql({ params: [DummyValue.STRING] })
  async isAssetFile(path: string): Promise<boolean> {
    const { rows } = await sql<{ used: boolean }>`
      SELECT exists(SELECT 1 FROM "asset" WHERE "originalPath" = ${path})
        OR exists(SELECT 1 FROM "asset_file" WHERE "path" = ${path}) AS "used"`.execute(this.db);
    return rows[0].used;
  }

  // Records that data arrived for the upload; `updatedAt` is its time of last activity.
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async touch(id: string, ownerId: string): Promise<void> {
    await this.db
      .updateTable('rufh.asset_upload as asset_upload')
      .set({ updatedAt: sql`now()` })
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .execute();
  }

  // An upload is stale when no data arrived for maxAgeHours; counting from the creation time instead would remove a
  // slow upload that is still running. The cutoff is `now()` in the database, the same clock that stamps `updatedAt`
  // (see `getForCleanupJob`), so a clock difference between hosts cannot mark a live upload as stale.
  @GenerateSql({ params: [DummyValue.NUMBER], stream: true })
  streamStale(maxAgeHours: number) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['id', 'ownerId'])
        // Also the uploads of a revoked, expired or upload-disabled link, whatever their age.
        .where((eb) =>
          eb.or([eb('updatedAt', '<', sql<Date>`now() - make_interval(hours => ${maxAgeHours})`), revokedGuestUpload]),
        )
        .stream()
    );
  }

  // The upload service uses this to answer a request for an upload whose `asset_upload` record is gone because it
  // already became an asset.
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getCompletionMetadata(assetId: string, ownerId: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select(['originalPath as path', 'fileModifiedAt', 'createdAt', 'checksum', 'fileSizeInByte as size'])
      .where('id', '=', assetId)
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
  }

  // Iterates every unfinished upload at startup. The startup pass uses it to queue the finalise job for a file that is
  // already whole.
  @GenerateSql({ params: [], stream: true })
  streamAll() {
    return this.db.selectFrom('rufh.asset_upload as asset_upload').select(['id', 'ownerId']).stream();
  }

  // The database clock, for timestamps that must agree across API processes. The upload service stamps the start time
  // of a request and the abort time of its successor from this one clock, so a difference between the clocks of two
  // hosts cannot make an abort compare wrong.
  @GenerateSql()
  async now(): Promise<Date> {
    const { rows } = await sql<{ now: Date }>`SELECT now() AS "now"`.execute(this.db);
    return rows[0].now;
  }

  // At most UPLOAD_LOCK_LIMIT callers of this process hold or wait for an upload lock; one more gets 503 at once. Each
  // caller keeps a pooled connection and needs a second one for its queries, so a few of them would stall the whole
  // pool for every client. The limit: utils/upload-limit.ts. The value is provisional.
  withUuidLock<R>(uuid: string, callback: () => Promise<R>): Promise<R> {
    return this.limitUploadLocks(() => this.withUnlimitedUuidLock(uuid, callback));
  }

  private async withUnlimitedUuidLock<R>(uuid: string, callback: () => Promise<R>): Promise<R> {
    let res;
    await this.db.connection().execute(async (connection) => {
      // Acquire outside the try block: a lock that was not taken must not be released.
      await this.acquireUuidLock(uuid, connection);
      try {
        res = await callback();
      } finally {
        await this.releaseUuidLock(uuid, connection);
      }
    });

    return res as R;
  }

  // Bounds the wait for the per-upload lock. Every waiter holds a pooled database connection, so requests retrying
  // behind one stuck or slow upload could use up the whole pool and take the server down. After the timeout the
  // request answers 503 and the client retries. The timeout value is provisional; 10s can also be hit legitimately
  // while another request hashes a very large file under the lock.
  private async acquireUuidLock(uuid: string, connection: Kysely<DB>): Promise<void> {
    await sql`SELECT set_config('lock_timeout', ${UUID_LOCK_TIMEOUT}, false)`.execute(connection);
    try {
      await sql`SELECT pg_advisory_lock(uuid_hash_extended(${uuid}, 0))`.execute(connection);
    } catch (error) {
      if ((error as { code?: string })?.code === POSTGRES_LOCK_NOT_AVAILABLE) {
        // The one log line of this timeout; the query log skips its dump: utils/upload-lock.ts.
        this.logger.warn(`Upload ${uuid} is busy: gave up waiting for its lock after ${UUID_LOCK_TIMEOUT}`);
        // Postgres can grant the lock at the moment it cancels the wait, leaving the connection to go back to the pool
        // holding it. Give it back here, on the same connection, if this session holds it; utils/upload-lock.ts.
        await releaseUploadLockIfHeld(uuid, connection);
        throw new ServiceUnavailableException('Upload is busy, try again later');
      }
      throw error;
    } finally {
      // the connection goes back to the pool, do not leave the timeout on it
      await sql`RESET lock_timeout`.execute(connection);
    }
  }

  private async releaseUuidLock(uuid: string, connection: Kysely<DB>): Promise<void> {
    await sql`SELECT pg_advisory_unlock(uuid_hash_extended(${uuid}, 0))`.execute(connection);
  }

  // What the fork has left in this database, for `immich-admin rufh-doctor` and `rufh-purge`. Works on any layout:
  // the old one (records in Immich's track, table in public), the new one, or none.
  async getRufhState() {
    const { rows } = await sql<{
      legacyRecords: number;
      legacyTable: boolean;
      forkSchema: boolean;
      forkTable: boolean;
    }>`
      SELECT
        (SELECT count(*)::int FROM "kysely_migrations" WHERE "name" IN (${sql.join(LEGACY_RUFH_MIGRATIONS)})) AS "legacyRecords",
        to_regclass('public.asset_upload') IS NOT NULL AS "legacyTable",
        to_regnamespace('rufh') IS NOT NULL AS "forkSchema",
        to_regclass('rufh.asset_upload') IS NOT NULL AS "forkTable"`.execute(this.db);
    const state = rows[0];

    let migrations: string[] = [];
    if (state.forkSchema) {
      const { rows: tracked } = await sql<{ found: boolean }>`
        SELECT to_regclass('rufh.rufh_migrations') IS NOT NULL AS "found"`.execute(this.db);
      if (tracked[0].found) {
        const { rows: names } = await sql<{ name: string }>`
          SELECT "name" FROM "rufh"."rufh_migrations" ORDER BY "name"`.execute(this.db);
        migrations = names.map(({ name }) => name);
      }
    }

    type Upload = { id: string; ownerId: string; path: string; size: string | number; createdAt: Date };
    let uploads: Upload[] = [];
    if (state.forkTable) {
      uploads = await this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['id', 'ownerId', 'path', 'size', 'createdAt'])
        .orderBy('createdAt')
        .execute();
    } else if (state.legacyTable && state.legacyRecords > 0) {
      // The old layout keeps them in public until this build starts once and moves the table
      const { rows: legacy } = await sql<Upload>`
        SELECT "id", "ownerId", "path", "size", "createdAt" FROM "public"."asset_upload" ORDER BY "createdAt"`.execute(
        this.db,
      );
      uploads = legacy;
    }

    const otherObjects = state.forkSchema ? await getOtherRufhObjects(this.db) : [];

    return { ...state, migrations, otherObjects, uploads };
  }

  // Removes the fork's schema, with its migration records, and the fork's settings in Immich's system configuration;
  // nothing else in Immich's schema is touched. Answers false and removes nothing when the table holds an upload that is
  // not in `exceptIds`, or when a lock is taken right now. Throws, removing nothing, when the schema holds anything but
  // the fork's tables.
  // Every table that the drop needs is locked first and without waiting: the server's own statements take these locks
  // in different orders, so a drop that waited for one while it held another could deadlock with an upload.
  async dropRufhSchema(exceptIds: string[]): Promise<boolean> {
    try {
      return await this.db.transaction().execute(async (tx) => {
        const { rows: found } = await sql<{ table: boolean }>`
          SELECT to_regclass('rufh.asset_upload') IS NOT NULL AS "table"`.execute(tx);
        if (found[0].table) {
          await sql`LOCK TABLE "public"."user", "public"."shared_link", "rufh"."asset_upload"
            IN ACCESS EXCLUSIVE MODE NOWAIT`.execute(tx);
          const { rows } = await sql<{ count: number }>`SELECT count(*)::int AS "count" FROM "rufh"."asset_upload"
            WHERE NOT ("id" = ANY(${exceptIds}::uuid[]))`.execute(tx);
          if (rows[0].count > 0) {
            return false;
          }
          // Only the skipped uploads are left: their files stay, but their reserved storage is given back.
          const skipped = await tx.selectFrom('rufh.asset_upload').select(['ownerId', 'size']).execute();
          for (const { ownerId, size } of skipped) {
            await this.releaseQuota(size, ownerId, tx);
          }
        }
        const otherObjects = await getOtherRufhObjects(tx);
        if (otherObjects.length > 0) {
          throw otherRufhObjectsError(otherObjects);
        }
        await sql`DROP SCHEMA IF EXISTS "rufh" CASCADE`.execute(tx);
        await removeRufhSettings(tx);
        return true;
      });
    } catch (error: any) {
      if (error.code === '55P03') {
        return false;
      }
      throw error;
    }
  }
}
