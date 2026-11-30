import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { extname } from 'node:path';
import { STAFF_ROLES as COURSE_STAFF_ROLES } from '../../common/constants/course-roles';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuthzService } from '../../auth/authz.service';
import { DocumentStorageService } from '../../infra/storage/document-storage.service';
import type { BffClaims } from '../../auth/bff-claims';
import { video_assets } from '@prisma/client';
import { serializeVideoAsset } from './video-asset.mapper';
import {
  buildMicroContentQueryProfile,
  buildYoutubeThumbnailUrl,
  buildYoutubeWatchUrl,
  extractYoutubeDetails,
  extractYoutubeVideoId,
  scoreVideoAssetSimilarity,
} from './video-similarity';
import type { AttachYoutubeVideoDto } from './dto/video-asset.dto';

const VISIBILITIES = ['PRIVATE', 'COURSE', 'PUBLIC'];
const STAFF_ROLES = [...COURSE_STAFF_ROLES, 'admin'];

@Injectable()
export class VideoAssetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly storage: DocumentStorageService,
  ) {}

  /**
   * Ai được xem một video: video công khai, chủ sở hữu, admin nền tảng, hoặc
   * thành viên khoá học khi video để COURSE. Fork và gắn vào bài học dùng chung
   * điều kiện này vì cả hai đều cho người gọi phát được file gốc.
   */
  private async canView(
    claims: BffClaims,
    asset: video_assets,
  ): Promise<boolean> {
    if (
      asset.visibility === 'PUBLIC' ||
      asset.owner_id === claims.sub ||
      claims.scope === 'admin'
    ) {
      return true;
    }
    if (asset.visibility === 'COURSE' && asset.course_id) {
      try {
        await this.authz.assertCourseAccess(claims, asset.course_id);
        return true;
      } catch (error) {
        if (error instanceof ForbiddenException) return false;
        throw error;
      }
    }
    return false;
  }

  /** Sửa, xoá, xác nhận upload: chủ sở hữu hoặc admin nền tảng. */
  private assertOwner(claims: BffClaims, asset: video_assets) {
    if (asset.owner_id !== claims.sub && claims.scope !== 'admin') {
      throw new ForbiddenException(
        'Chỉ người tạo video mới được thay đổi video này.',
      );
    }
  }

  /**
   * Kiểm tra mã băm SHA-256 để chống upload trùng lặp file.
   */
  async checkHash(claims: BffClaims, input: { fileHash: string }) {
    if (!input.fileHash) {
      return { found: false };
    }

    const existing = await this.prisma.video_assets.findFirst({
      where: {
        file_hash: input.fileHash,
        deleted_at: null,
        OR: [{ owner_id: claims.sub }, { visibility: 'PUBLIC' }],
      },
      include: {
        creator: { select: { display_name: true } },
      },
    });

    if (!existing) {
      return { found: false };
    }

    return {
      found: true,
      asset: {
        ...serializeVideoAsset(existing),
        creatorName: existing.creator?.display_name,
      },
    };
  }

  /**
   * Khởi tạo phiên upload video: tạo bản ghi video_assets (UPLOADING) và cấp presigned URL.
   */
  async createUpload(
    claims: BffClaims,
    input: {
      title: string;
      description?: string;
      tags?: string[];
      filename: string;
      mimeType?: string;
      fileHash?: string;
      sizeBytes?: number;
      courseId?: string;
    },
  ) {
    if (input.courseId) {
      await this.authz.assertCourseAccess(claims, input.courseId, STAFF_ROLES);
    }

    const ext = extname(input.filename || '').toLowerCase();
    if (!['.mp4', '.webm'].includes(ext)) {
      throw new BadRequestException(
        'Chỉ chấp nhận video định dạng .mp4 hoặc .webm.',
      );
    }

    const asset = await this.prisma.video_assets.create({
      data: {
        title: input.title || input.filename,
        description: input.description,
        tags: input.tags || [],
        source_type: 'USER_UPLOAD',
        status: 'UPLOADING',
        transcript_status: 'PENDING',
        file_hash: input.fileHash,
        size_bytes: input.sizeBytes ? BigInt(input.sizeBytes) : undefined,
        mime_type:
          input.mimeType || (ext === '.webm' ? 'video/webm' : 'video/mp4'),
        visibility: input.courseId ? 'COURSE' : 'PRIVATE',
        owner_id: claims.sub,
        course_id: input.courseId || null,
      },
    });

    const objectKey = `video-assets/${claims.sub}/${asset.asset_id}/video${ext}`;
    const uploadUrl = await this.storage.createPresignedUploadUrl(
      objectKey,
      15 * 60,
    );

    await this.prisma.video_assets.update({
      where: { asset_id: asset.asset_id },
      data: { object_key: objectKey },
    });

    return {
      assetId: asset.asset_id,
      uploadUrl,
      objectKey,
    };
  }

  /**
   * Xác nhận video đã tải lên thành công và cập nhật metadata.
   */
  async confirmUpload(
    claims: BffClaims,
    input: { assetId: string; sizeBytes?: number; durationMs?: number },
  ) {
    const asset = await this.prisma.video_assets.findFirst({
      where: { asset_id: input.assetId, deleted_at: null },
    });
    if (!asset) {
      throw new NotFoundException('Video asset not found');
    }
    this.assertOwner(claims, asset);

    const updated = await this.prisma.video_assets.update({
      where: { asset_id: asset.asset_id },
      data: {
        status: 'READY',
        size_bytes: input.sizeBytes
          ? BigInt(input.sizeBytes)
          : asset.size_bytes,
        duration_ms:
          input.durationMs && input.durationMs > 0 ? input.durationMs : 60000,
        updated_at: new Date(),
      },
    });

    return serializeVideoAsset(updated);
  }

  /**
   * Danh sách video trong Kho học liệu có phân trang và bộ lọc.
   */
  async listAssets(
    claims: BffClaims,
    input: {
      scope?: 'mine' | 'course' | 'public';
      courseId?: string;
      sourceType?: string;
      search?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    const where: any = { deleted_at: null };

    if (input.scope === 'mine') {
      where.owner_id = claims.sub;
    } else if (input.scope === 'course' && input.courseId) {
      await this.authz.assertCourseAccess(claims, input.courseId);
      where.course_id = input.courseId;
      where.OR = [
        { visibility: { in: ['COURSE', 'PUBLIC'] } },
        { owner_id: claims.sub },
      ];
    } else if (input.scope === 'public') {
      where.visibility = 'PUBLIC';
    } else {
      // Mặc định: hiện các video công khai hoặc của chính người dùng
      where.OR = [{ owner_id: claims.sub }, { visibility: 'PUBLIC' }];
      if (input.courseId) {
        where.OR.push({ course_id: input.courseId, visibility: 'COURSE' });
      }
    }

    if (input.sourceType) {
      where.source_type = input.sourceType;
    }

    if (input.search && input.search.trim()) {
      const q = input.search.trim();
      where.AND = [
        {
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { description: { contains: q, mode: 'insensitive' } },
            { tags: { has: q } },
          ],
        },
      ];
    }

    const take = Math.min(Math.max(input.limit || 20, 1), 100);
    const skip = Math.max(input.offset || 0, 0);

    const [items, total] = await Promise.all([
      this.prisma.video_assets.findMany({
        where,
        take,
        skip,
        orderBy: { created_at: 'desc' },
        include: {
          creator: { select: { display_name: true } },
          courses: { select: { code: true, subject_code: true, name: true } },
        },
      }),
      this.prisma.video_assets.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        ...serializeVideoAsset(item),
        creatorName: item.creator?.display_name,
        courseName: item.courses?.name,
        courseCode: item.courses?.subject_code ?? item.courses?.code,
      })),
      total,
      limit: take,
      offset: skip,
    };
  }

  /**
   * Lấy chi tiết một video asset.
   */
  async getAsset(claims: BffClaims, input: { assetId: string }) {
    const asset = await this.prisma.video_assets.findFirst({
      where: { asset_id: input.assetId },
      include: {
        creator: { select: { display_name: true } },
        courses: { select: { code: true, subject_code: true, name: true } },
      },
    });
    if (!asset || asset.deleted_at || !(await this.canView(claims, asset))) {
      throw new NotFoundException('Video asset not found');
    }

    return {
      ...serializeVideoAsset(asset),
      creatorName: asset.creator?.display_name,
      courseName: asset.courses?.name,
      courseCode: asset.courses?.subject_code ?? asset.courses?.code,
    };
  }

  /**
   * Lấy Presigned GET URL kèm kiểm tra Quyền truy cập bắc cầu (Transitive Access).
   */
  async getStreamUrl(
    claims: BffClaims,
    input: { assetId: string; microContentId?: string },
  ) {
    const asset = await this.prisma.video_assets.findUnique({
      where: { asset_id: input.assetId },
    });
    if (!asset) {
      throw new NotFoundException('Video asset not found');
    }

    // Công khai, chủ sở hữu, hoặc thành viên khoá học khi để COURSE.
    let authorized = await this.canView(claims, asset);

    // Quyền bắc cầu: thành viên khoá học của bài micro-content đang dùng video này.
    if (!authorized && input.microContentId) {
      const mc = await this.prisma.micro_contents.findFirst({
        where: {
          micro_content_id: input.microContentId,
          video_asset_id: asset.asset_id,
        },
      });
      if (mc) {
        try {
          await this.authz.assertCourseAccess(claims, mc.course_id);
          authorized = true;
        } catch (error) {
          if (!(error instanceof ForbiddenException)) throw error;
        }
      }
    }

    if (!authorized) {
      throw new ForbiddenException('Bạn không có quyền truy cập video này.');
    }

    if (
      asset.source_type === 'YOUTUBE' ||
      asset.object_key?.startsWith('youtube:')
    ) {
      const yt = extractYoutubeDetails(asset.object_key, asset.ai_options);
      if (!yt.youtubeEmbedUrl) {
        throw new BadRequestException('Liên kết video YouTube không hợp lệ.');
      }
      return {
        url: yt.youtubeEmbedUrl,
        mimeType: 'video/youtube',
        durationMs: asset.duration_ms || 0,
        title: asset.title,
        ...yt,
      };
    }

    if (!asset.object_key) {
      throw new BadRequestException('Video chưa sẵn sàng để phát.');
    }

    const url = await this.storage.createPresignedDownloadUrl(
      asset.object_key,
      2 * 3600,
    );

    return {
      url,
      mimeType: asset.mime_type || 'video/mp4',
      durationMs: asset.duration_ms || 0,
      title: asset.title,
    };
  }

  /**
   * Cập nhật thông tin và quyền riêng tư (visibility) của video.
   */
  async updateAsset(
    claims: BffClaims,
    input: {
      assetId: string;
      title?: string;
      description?: string;
      tags?: string[];
      visibility?: string;
      allowFork?: boolean;
    },
  ) {
    const asset = await this.prisma.video_assets.findFirst({
      where: { asset_id: input.assetId, deleted_at: null },
    });
    if (!asset) {
      throw new NotFoundException('Video asset not found');
    }
    this.assertOwner(claims, asset);
    if (
      input.visibility !== undefined &&
      !VISIBILITIES.includes(input.visibility)
    ) {
      throw new BadRequestException(
        'visibility phải là PRIVATE, COURSE hoặc PUBLIC.',
      );
    }
    if (input.visibility === 'COURSE' && !asset.course_id) {
      throw new BadRequestException(
        'Video chưa thuộc khoá học nào nên không thể để COURSE.',
      );
    }

    const updated = await this.prisma.video_assets.update({
      where: { asset_id: asset.asset_id },
      data: {
        title: input.title !== undefined ? input.title : asset.title,
        description:
          input.description !== undefined
            ? input.description
            : asset.description,
        tags: input.tags !== undefined ? input.tags : asset.tags,
        visibility:
          input.visibility !== undefined ? input.visibility : asset.visibility,
        allow_fork:
          input.allowFork !== undefined ? input.allowFork : asset.allow_fork,
        updated_at: new Date(),
      },
    });

    return serializeVideoAsset(updated);
  }

  /**
   * Xóa video an toàn: nếu đang được bài học sử dụng (usage_count > 0) thì Soft Delete.
   */
  async deleteAsset(claims: BffClaims, input: { assetId: string }) {
    const asset = await this.prisma.video_assets.findFirst({
      where: { asset_id: input.assetId, deleted_at: null },
    });
    if (!asset) {
      throw new NotFoundException('Video asset not found');
    }
    this.assertOwner(claims, asset);

    // Luôn Soft Delete để bảo toàn liên kết của các bài học cũ
    await this.prisma.video_assets.update({
      where: { asset_id: asset.asset_id },
      data: {
        deleted_at: new Date(),
        visibility: 'PRIVATE',
      },
    });

    return {
      success: true,
      softDeleted: true,
      inUse: asset.usage_count > 0,
      message:
        asset.usage_count > 0
          ? 'Video đang được sử dụng trong bài học nên đã được chuyển sang chế độ ẩn khỏi thư viện.'
          : 'Đã xóa video khỏi thư viện.',
    };
  }

  /**
   * Fork AI Video: sao chép kịch bản sư phạm để giảng viên khác tùy biến.
   */
  async forkAsset(
    claims: BffClaims,
    input: { assetId: string; targetCourseId?: string; newTitle?: string },
  ) {
    const source = await this.prisma.video_assets.findFirst({
      where: { asset_id: input.assetId, deleted_at: null },
    });
    // Bản fork dùng chung file gốc và người fork thành chủ sở hữu, nên chỉ fork
    // được video mà chính người gọi đang xem được.
    if (!source || !(await this.canView(claims, source))) {
      throw new NotFoundException('Video asset not found');
    }
    if (!source.allow_fork && source.owner_id !== claims.sub) {
      throw new BadRequestException(
        'Video này không cho phép nhân bản kịch bản.',
      );
    }
    if (input.targetCourseId) {
      await this.authz.assertCourseAccess(
        claims,
        input.targetCourseId,
        STAFF_ROLES,
      );
    }

    const forked = await this.prisma.video_assets.create({
      data: {
        title: input.newTitle || `${source.title} (Bản sao)`,
        description: source.description,
        tags: source.tags,
        source_type: source.source_type,
        status: source.status,
        transcript_status: source.transcript_status,
        object_key: source.object_key,
        thumbnail_key: source.thumbnail_key,
        duration_ms: source.duration_ms,
        size_bytes: source.size_bytes,
        mime_type: source.mime_type,
        visibility: input.targetCourseId ? 'COURSE' : 'PRIVATE',
        ai_prompt: source.ai_prompt,
        ai_options: source.ai_options as any,
        ai_script: source.ai_script as any,
        transcript_text: source.transcript_text,
        owner_id: claims.sub,
        // Không kế thừa khoá học nguồn: người fork chưa chắc là nhân sự của khoá đó.
        course_id: input.targetCourseId || null,
        forked_from_id: source.asset_id,
        usage_count: 0,
      },
    });

    return serializeVideoAsset(forked);
  }

  /**
   * Gắn video asset vào bài học micro_contents, đồng bộ usage_count bằng Transaction.
   */
  async attachToMicroContent(
    claims: BffClaims,
    input: { microContentId: string; assetId?: string | null },
  ) {
    // Web gửi assetId: null để gỡ video. Thiếu hẳn trường thì không đoán là gỡ.
    if (input.assetId === undefined) {
      throw new BadRequestException(
        'Thiếu assetId (gửi null để gỡ video khỏi bài).',
      );
    }
    const assetId = input.assetId;
    return this.prisma.$transaction(async (tx) => {
      const currentLesson = await tx.micro_contents.findFirst({
        where: { micro_content_id: input.microContentId, deleted_at: null },
        select: {
          micro_content_id: true,
          video_asset_id: true,
          course_id: true,
        },
      });
      if (!currentLesson) {
        throw new NotFoundException('Micro content not found');
      }
      await this.authz.assertCourseAccess(
        claims,
        currentLesson.course_id,
        STAFF_ROLES,
      );

      if (currentLesson.video_asset_id === assetId) {
        return { success: true, unchanged: true };
      }

      // Giảm usage_count của video cũ
      if (currentLesson.video_asset_id) {
        await tx.video_assets.updateMany({
          where: { asset_id: currentLesson.video_asset_id },
          data: { usage_count: { decrement: 1 } },
        });
      }

      let assetRecord = null;
      // Tăng usage_count của video mới
      if (assetId) {
        assetRecord = await tx.video_assets.findFirst({
          where: { asset_id: assetId, deleted_at: null },
        });
        // Gắn vào bài là cho cả khoá học phát được video, nên phải là video người gọi xem được.
        if (!assetRecord || !(await this.canView(claims, assetRecord))) {
          throw new NotFoundException('Video asset not found');
        }

        await tx.video_assets.update({
          where: { asset_id: assetId },
          data: { usage_count: { increment: 1 } },
        });
      }

      // Cập nhật liên kết trên bài học
      await tx.micro_contents.update({
        where: { micro_content_id: input.microContentId },
        data: {
          video_asset_id: assetId || null,
          video_object_key: assetRecord?.object_key || null,
          video_mime_type: assetRecord?.mime_type || null,
          video_duration_ms: assetRecord?.duration_ms || null,
          video_size_bytes: assetRecord?.size_bytes || null,
          video_status: assetRecord?.status || 'NONE',
          video_source:
            assetRecord?.source_type === 'AI_STUDIO'
              ? 'AI'
              : assetRecord?.source_type === 'YOUTUBE'
                ? 'YOUTUBE'
                : 'UPLOAD',
          video_error: null,
          updated_at: new Date(),
        },
      });

      return {
        success: true,
        videoAssetId: assetId,
        videoStatus: assetRecord?.status || 'NONE',
      };
    });
  }

  /**
   * Đề xuất các video sẵn có trong kho học liệu có nội dung tương tự với bài Micro Content.
   */
  async recommendForMicroContent(
    claims: BffClaims,
    input: { microContentId?: string; limit?: number },
  ) {
    if (!input.microContentId || !input.microContentId.trim()) {
      throw new BadRequestException('Thiếu microContentId.');
    }

    const mc = await this.prisma.micro_contents.findFirst({
      where: { micro_content_id: input.microContentId, deleted_at: null },
      include: {
        learning_outcome: { select: { code: true, statement_vi: true } },
        source_document: { select: { document_id: true, title: true } },
      },
    });
    if (!mc) {
      throw new NotFoundException('Micro content not found');
    }

    await this.authz.assertCourseAccess(claims, mc.course_id, STAFF_ROLES);

    let slideChunkTexts: string[] = [];
    if (mc.source_document_id && this.prisma.chunks?.findMany) {
      const chunkWhere: Record<string, unknown> = {
        document_id: mc.source_document_id,
        deleted_at: null,
      };
      if (mc.source_page_from || mc.source_page_to) {
        chunkWhere.page_number = {
          ...(mc.source_page_from ? { gte: mc.source_page_from } : {}),
          ...(mc.source_page_to ? { lte: mc.source_page_to } : {}),
        };
      }
      const chunks = await this.prisma.chunks.findMany({
        where: chunkWhere,
        take: 6,
        orderBy: [{ page_number: 'asc' }, { chunk_id: 'asc' }],
        select: { content: true },
      });
      slideChunkTexts = chunks
        .map((c) => c.content)
        .filter((t): t is string => Boolean(t));
    }

    const profile = buildMicroContentQueryProfile({
      title: mc.title,
      description: mc.description,
      loCode: mc.learning_outcome?.code ?? null,
      loStatement: mc.learning_outcome?.statement_vi ?? null,
      sourceDocumentTitle: mc.source_document?.title ?? null,
      aiPrompt: mc.ai_prompt,
      aiScript: mc.ai_script,
      slideChunkTexts,
    });

    const candidates = await this.prisma.video_assets.findMany({
      where: {
        deleted_at: null,
        status: 'READY',
        OR: [
          { owner_id: claims.sub },
          { visibility: 'PUBLIC' },
          { course_id: mc.course_id, visibility: 'COURSE' },
        ],
      },
      take: 200,
      orderBy: [{ usage_count: 'desc' }, { created_at: 'desc' }],
      include: {
        creator: { select: { display_name: true } },
        courses: { select: { code: true, name: true } },
      },
    });

    const limit = Math.min(Math.max(input.limit || 6, 1), 20);
    const scored = candidates
      .map((candidate) => {
        const sim = scoreVideoAssetSimilarity(profile, candidate, mc.course_id);
        return {
          candidate,
          ...sim,
        };
      })
      .filter((entry) => entry.matchScore >= 10)
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        if (b.candidate.usage_count !== a.candidate.usage_count) {
          return b.candidate.usage_count - a.candidate.usage_count;
        }
        const tA = a.candidate.created_at
          ? new Date(a.candidate.created_at).getTime()
          : 0;
        const tB = b.candidate.created_at
          ? new Date(b.candidate.created_at).getTime()
          : 0;
        return tB - tA;
      })
      .slice(0, limit);

    return {
      microContentId: mc.micro_content_id,
      suggestedQuery: profile.suggestedQuery,
      keywords: profile.topKeywords,
      totalCandidates: candidates.length,
      items: scored.map(({ candidate, matchScore, matchReasons, matchedKeywords }) => ({
        ...serializeVideoAsset(candidate),
        creatorName: candidate.creator?.display_name,
        courseName: candidate.courses?.name,
        courseCode: candidate.courses?.code,
        matchScore,
        matchReasons,
        matchedKeywords,
        isCurrentlyAttached: candidate.asset_id === mc.video_asset_id,
      })),
    };
  }

  /**
   * Lưu video YouTube vào kho học liệu (hoặc tái sử dụng bản ghi trùng) và gắn vào Micro Content.
   */
  async attachYoutubeVideo(claims: BffClaims, input: AttachYoutubeVideoDto) {
    const videoId = extractYoutubeVideoId(input.youtubeVideoId);
    if (!videoId) {
      throw new BadRequestException('ID video YouTube không hợp lệ.');
    }

    const startSec =
      typeof input.startSec === 'number' && Number.isFinite(input.startSec)
        ? Math.max(0, Math.floor(input.startSec))
        : null;
    const endSec =
      typeof input.endSec === 'number' && Number.isFinite(input.endSec)
        ? Math.floor(input.endSec)
        : null;
    if (endSec !== null && endSec <= (startSec ?? 0)) {
      throw new BadRequestException(
        'Thời điểm kết thúc phải lớn hơn thời điểm bắt đầu.',
      );
    }

    const title = (input.title || '').trim().slice(0, 250);
    if (!title) {
      throw new BadRequestException('Tiêu đề video không được để trống.');
    }

    return this.prisma.$transaction(async (tx) => {
      const currentLesson = await tx.micro_contents.findFirst({
        where: { micro_content_id: input.microContentId, deleted_at: null },
        select: {
          micro_content_id: true,
          video_asset_id: true,
          course_id: true,
        },
      });
      if (!currentLesson) {
        throw new NotFoundException('Micro content not found');
      }
      await this.authz.assertCourseAccess(
        claims,
        currentLesson.course_id,
        STAFF_ROLES,
      );

      const objectKey = `youtube:${videoId}`;
      const effectiveDurationMs =
        startSec !== null && endSec !== null
          ? (endSec - startSec) * 1000
          : input.durationMs && input.durationMs > 0
            ? Math.round(input.durationMs)
            : 180000;

      const aiOptions = {
        youtubeVideoId: videoId,
        channelTitle: input.channelTitle?.trim() || null,
        thumbnailUrl: buildYoutubeThumbnailUrl(videoId),
        watchUrl: buildYoutubeWatchUrl(videoId),
        startSec,
        endSec,
      };

      const existingSame = await tx.video_assets.findMany({
        where: {
          course_id: currentLesson.course_id,
          object_key: objectKey,
          source_type: 'YOUTUBE',
          deleted_at: null,
        },
      });

      let chosenAsset = existingSame.find((row) => {
        const opts =
          row.ai_options &&
          typeof row.ai_options === 'object' &&
          !Array.isArray(row.ai_options)
            ? (row.ai_options as Record<string, unknown>)
            : null;
        const rowStart =
          typeof opts?.startSec === 'number' ? opts.startSec : null;
        const rowEnd = typeof opts?.endSec === 'number' ? opts.endSec : null;
        return rowStart === startSec && rowEnd === endSec;
      });

      if (!chosenAsset) {
        const cleanTags = Array.from(
          new Set([
            'youtube',
            ...(Array.isArray(input.tags)
              ? input.tags
                  .map((t) => String(t).trim())
                  .filter(Boolean)
              : []),
          ]),
        ).slice(0, 10);

        chosenAsset = await tx.video_assets.create({
          data: {
            title,
            description: input.description?.trim() || null,
            tags: cleanTags,
            source_type: 'YOUTUBE',
            status: 'READY',
            transcript_status: 'NONE',
            object_key: objectKey,
            duration_ms: effectiveDurationMs,
            mime_type: 'video/youtube',
            visibility: 'COURSE',
            allow_fork: false,
            ai_options: aiOptions as any,
            owner_id: claims.sub,
            course_id: currentLesson.course_id,
            usage_count: 0,
          },
        });
      }

      if (currentLesson.video_asset_id !== chosenAsset.asset_id) {
        if (currentLesson.video_asset_id) {
          await tx.video_assets.updateMany({
            where: { asset_id: currentLesson.video_asset_id },
            data: { usage_count: { decrement: 1 } },
          });
        }
        chosenAsset = await tx.video_assets.update({
          where: { asset_id: chosenAsset.asset_id },
          data: { usage_count: { increment: 1 } },
        });
      }

      await tx.micro_contents.update({
        where: { micro_content_id: currentLesson.micro_content_id },
        data: {
          video_asset_id: chosenAsset.asset_id,
          video_object_key: objectKey,
          video_mime_type: 'video/youtube',
          video_duration_ms: effectiveDurationMs,
          video_size_bytes: null,
          video_status: 'READY',
          video_source: 'YOUTUBE',
          video_error: null,
          updated_at: new Date(),
        },
      });

      return {
        success: true,
        asset: serializeVideoAsset(chosenAsset),
        videoAssetId: chosenAsset.asset_id,
        videoStatus: 'READY',
        videoSource: 'YOUTUBE',
        ...extractYoutubeDetails(objectKey, aiOptions),
      };
    });
  }
}
