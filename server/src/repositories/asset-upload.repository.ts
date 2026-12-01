import { Injectable } from '@nestjs/common';
import { sql, type Insertable, type Kysely, type SqlBool } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import {
  UPLOAD_MAX_OPEN_PER_LINK,
  UPLOAD_MAX_OPEN_PER_USER,
  UPLOAD_MAX_RESERVED_BYTES_PER_LINK,
  UPLOAD_MAX_RESERVED_BYTES_PER_USER,
} from 'src/constants.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetMetadataKey, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { AssetUploadTable } from 'src/schema/tables/asset-upload.table.js';

// RUFH-FIX [steps 117, 118]: whether the shared link an upload was started through can still take an upload: the link
// exists, has not expired (database clock), still allows uploads and, for an album link, its album is not deleted. A
// row whose link was deleted has `sharedLinkId` null (ON DELETE SET NULL), so nothing matches and the answer is false.
const linkUsable = sql<boolean>`exists (
  select 1
  from "shared_link"
  left join "album" on "album"."id" = "shared_link"."albumId"
  where "shared_link"."id" = "asset_upload"."sharedLinkId"
    and ("shared_link"."expiresAt" is null or "shared_link"."expiresAt" > now())
    and "shared_link"."allowUpload"
    and ("shared_link"."albumId" is null or ("album"."id" is not null and "album"."deletedAt" is null))
)`;
// RUFH-FIX [step 118]: an upload a guest started whose link can no longer take it. The cleanup takes such a row
// whatever its age: its reservation is released at the next nightly run, not `maxAgeHours` after the link went away
// (deleting a link updates the row, which stamps `updatedAt` and would otherwise make it fresh again) (issue #112).
const revokedGuestUpload = sql<SqlBool>`("asset_upload"."startedByLink" and not ${linkUsable})`;

// RUFH-FIX [step 130]: thrown inside the create transaction to roll the insert back when the quota cannot take it
class QuotaExceeded extends Error {}

// RUFH-FIX [step 119]: the caps on unfinished uploads, one set per user and one per shared link (issue #112)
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

// RUFH-FIX [step 15]: reads and writes the `asset_upload` table, where a resumable upload lives until its last byte
// has arrived. `complete` is the only place that turns an upload into an asset: it does so in one transaction, so
// the asset, its size and its links appear together or not at all.
@Injectable()
export class AssetUploadRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  // RUFH-BUILD [quota-reserve-at-start]: reserve the full declared size against the quota atomically with the insert
  // (issue #25 closes the old check-at-start/charge-at-completion TOCTOU). The conditional UPDATE increments the
  // usage only when there is room, using the database's own `quotaSizeInBytes` column (authoritative, not a stale
  // token claim). `quotaSizeInBytes IS NULL` means unlimited and still increments the usage for tracking, as the old
  // charge did. A failing UPDATE (0 rows) means over quota: no row is written and nothing is charged. An abandoned
  // upload then holds its reservation until `remove` releases it or `complete` turns it into the charge (issue #37).
  // RUFH-FIX [step 119]: a caller cannot hold an unbounded number of unfinished uploads, or bytes (issue #112). The
  // uploads the owner started and the uploads guests started (through any shared link) are counted apart, each
  // against the per-user caps, so guests cannot use up the owner's own allowance: the resumable app has no other path
  // when it is refused. A guest's start is also held to the caps of its own link. The owner row is locked first, so
  // two starts of one owner are serialised and cannot both pass the count. A second start of a file that is already
  // being uploaded skips the caps, so it still reaches the checksum constraint and is answered with the address of
  // the existing upload, never with the cap answer. The sums come back as strings, so they are compared as BigInt.
  // A cap hit writes and charges nothing.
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

        // RUFH-FIX [step 130]: the row goes in before the quota is charged, so a second start of a file that is already
        // being uploaded meets the checksum constraint first and is answered with the address of the existing upload.
        // Charged first, it was refused as over quota whenever the remaining quota could not hold the file a second
        // time, and the client stopped its run instead of resuming (issue #113). A failed charge rolls the insert back.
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

  // RUFH-FIX [#88]: `livePhotoVideoId` is read so the completion can check the motion video before creating the asset
  // RUFH-FIX [step 115]: with `sharedLinkId`, only an upload that this link started is returned, so a shared-link
  // guest cannot read, resume, cancel or truncate the owner's other uploads (issues #14, #112). Without it (the owner,
  // the jobs), every upload of the owner is reachable, including the ones a guest started.
  @GenerateSql(
    { params: [DummyValue.UUID, DummyValue.UUID] },
    { name: 'scoped to a shared link', params: [DummyValue.UUID, DummyValue.UUID, DummyValue.UUID] },
  )
  get(id: string, ownerId: string, sharedLinkId?: string) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        // RUFH-FIX [step 144]: `metadata` is read so the completion can write the items once the asset exists (issue #69)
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

  // RUFH-FIX [#53]: staleness is checked in the database with the same clock that stamps `updatedAt`, so a clock
  // difference between the API host and the database host cannot make the job cancel a live upload.
  // RUFH-FIX [#54]: like every mutation on this table, this is scoped to the owner, so a caller that only knows an id
  // cannot read or act on another user's upload (defense in depth; the service already checks ownership).
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.NUMBER] })
  getForCleanupJob(id: string, ownerId: string, maxAgeHours: number) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['path', 'size', 'checksum', 'fileModifiedAt'])
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        // RUFH-FIX [step 118]: stale, or started by a guest whose link can no longer take it (issue #112)
        .where((eb) =>
          eb.or([eb('updatedAt', '<', sql<Date>`now() - make_interval(hours => ${maxAgeHours})`), revokedGuestUpload]),
        )
        .executeTakeFirst()
    );
  }

  // RUFH-FIX [step 115]: the same shared-link scope as `get` (issues #14, #112)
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

  // RUFH-FIX [step 117]: the shared link an upload was started through, and whether that link can still take an
  // upload: it exists, has not expired (database clock), still allows uploads and, for an album link, its album is not
  // deleted (issues #107, #112). The cleanup and finalise jobs complete a guest's upload only through a usable link and
  // cancel it otherwise; `startedByLink` keeps the guest origin after the link row is gone (its FK sets the id null).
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

  @GenerateSql({
    params: [DummyValue.UUID, AssetType.Image, DummyValue.UUID, { albumId: DummyValue.UUID, id: DummyValue.UUID }],
  })
  complete(id: string, type: AssetType, ownerId: string, sharedLink?: { albumId?: string | null; id: string }) {
    return this.db.transaction().execute(async (tx) => {
      // deleting the row first makes a second call a no-op; scoped to the owner (issue #54)
      const upload = await tx
        .deleteFrom('rufh.asset_upload as asset_upload')
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .returningAll()
        .executeTakeFirst();
      if (!upload) {
        return;
      }

      // RUFH-FIX [#88]: the motion video must already exist for a live photo to link. When the photo completes
      // first (video still uploading), the completion is rejected before it gets here (AssetUploadService.onComplete
      // throws, like asset.util `onBeforeLink` in the multipart path), so the silent drop this select used to guard
      // against no longer reaches a client. Re-linking on the video's later completion would need the video to hide
      // itself for the photo, plus keeping a dangling reference here — still a future-client concern.
      // RUFH-FIX step 60: like asset.util `onBeforeLink`, the owner's video is linked whatever its visibility but hidden
      // only when it is on the timeline; the caller announces that hide with AssetHide after the commit (issue #75).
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
          originalPath: upload.path,
          originalFileName: upload.originalFileName,
          fileCreatedAt: upload.fileCreatedAt,
          fileModifiedAt: upload.fileModifiedAt,
          localDateTime: upload.fileCreatedAt,
          type,
          isFavorite: upload.isFavorite,
          livePhotoVideoId: motionAsset?.id ?? null,
          // RUFH-FIX step 64: like the legacy upload, created with the visibility the client sent (issue #78)
          visibility: upload.visibility,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await tx.insertInto('asset_exif').values({ assetId: id, fileSizeInByte: upload.size }).execute();

      // RUFH-FIX [step 144]: the derived `{iCloudId}` entry is written only when the client sent no `mobile-app` item
      // of its own. A client item wins whole and is never merged with this one; the service writes it after the
      // commit, with the legacy upsert (issue #69).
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

      // RUFH-BUILD [quota-reserve-at-start]: the quota was already reserved when the upload started (see create), so
      // nothing is charged here — charging again would double-count. The reservation made at start is the charge.

      return { ...asset, livePhotoVideoHidden };
    });
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async remove(id: string, ownerId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      // RUFH-BUILD [quota-reserve-at-start]: release the reservation made at create, atomically with the delete. A
      // no-op delete (no such row) must not touch the quota.
      // RUFH-FIX step 58: never below zero; a sync that raced the create may not hold this reservation (issue #73).
      const deleted = await tx
        .deleteFrom('rufh.asset_upload as asset_upload')
        .where('id', '=', id)
        .where('ownerId', '=', ownerId)
        .returning('size')
        .executeTakeFirst();
      if (!deleted) {
        return;
      }
      await tx
        .updateTable('user')
        .set({ quotaUsageInBytes: sql`greatest("quotaUsageInBytes" - ${deleted.size}, 0)` })
        .where('id', '=', ownerId)
        .execute();
    });
  }

  // RUFH-FIX [step 21]: records that data arrived for the upload; `updatedAt` is its time of last activity
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async touch(id: string, ownerId: string): Promise<void> {
    await this.db
      .updateTable('rufh.asset_upload as asset_upload')
      .set({ updatedAt: sql`now()` })
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .execute();
  }

  // RUFH-FIX [step 21]: an upload is stale when no data arrived for maxAgeHours. Alternative (original PR and
  // build-plan document): count from the creation time, which removes a slow upload that is still running.
  // RUFH-FIX [#53]: the cutoff is `now()` in the database, the same clock that stamps `updatedAt` (see
  // getForCleanupJob), so a clock difference between hosts cannot mark a live upload as stale.
  @GenerateSql({ params: [DummyValue.NUMBER], stream: true })
  streamStale(maxAgeHours: number) {
    return (
      this.db
        .selectFrom('rufh.asset_upload as asset_upload')
        .select(['id', 'ownerId'])
        // RUFH-FIX [step 118]: also the uploads of a revoked, expired or upload-disabled link, whatever their age
        .where((eb) =>
          eb.or([eb('updatedAt', '<', sql<Date>`now() - make_interval(hours => ${maxAgeHours})`), revokedGuestUpload]),
        )
        .stream()
    );
  }

  // RUFH-BUILD [S7]: iterate every unfinished upload at startup. The round-down (issue #66) uses it to recover a
  // torn tail from a crash mid-PATCH and to queue the finalise job for a file that is already whole.
  @GenerateSql({ params: [], stream: true })
  streamAll() {
    return this.db.selectFrom('rufh.asset_upload as asset_upload').select(['id', 'ownerId']).stream();
  }
}
