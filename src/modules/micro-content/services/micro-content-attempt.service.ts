import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  COURSE_ROLES,
  STAFF_ROLES,
} from '../../../common/constants/course-roles';
import { PrismaService } from '../../../infra/prisma/prisma.service';
import { AuthzService } from '../../../auth/authz.service';
import type { BffClaims } from '../../../auth/bff-claims';
import { MICRO_CONTENT_GRADING_REQUESTED } from '../../../messaging/event-types';
import { gradeAnswer } from '../../question/question-types';
import { gradingInput, submissionScore } from '../../question/answer-grading';

const MC_PARTICIPANT_ROLES = [COURSE_ROLES.LEARNER, ...STAFF_ROLES, 'admin'];
const MC_CLAIM_STAFF_ROLES = [...STAFF_ROLES, 'admin', 'teacher'];

export type SubmitAnswerInput = {
  questionId: string;
  chosenAnswer: unknown;
};

/**
 * Giao câu tự luận của một lượt nộp cho worker
 * (contracts/integration-events/v1/micro-content-grading-requested.json). Lệnh
 * tự chứa: `answers` mang đề lúc nộp và bài làm, worker không đọc
 * micro_content_answers; `answer_ids` chỉ còn cho worker bản cũ.
 */
export function microContentGradingEvent(input: {
  attemptId: string;
  courseId: string;
  microContentId: string;
  answers: Array<{
    answerId: string;
    gradingInput: Prisma.InputJsonValue;
    chosenAnswer: Prisma.InputJsonValue | null;
  }>;
}) {
  return {
    event_type: MICRO_CONTENT_GRADING_REQUESTED,
    aggregate_type: 'micro_content_attempt',
    aggregate_id: input.attemptId,
    payload: {
      attempt_id: input.attemptId,
      course_id: input.courseId,
      micro_content_id: input.microContentId,
      answer_ids: input.answers.map((a) => a.answerId),
      answers: input.answers.map((a) => ({
        answer_id: a.answerId,
        grading_input: a.gradingInput,
        chosen_answer: a.chosenAnswer,
      })),
    } as Prisma.InputJsonValue,
  };
}

@Injectable()
export class MicroContentAttemptService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
  ) {}

  /**
   * Cập nhật tiến độ xem video (heartbeat định kỳ ~10s từ client).
   * Chống tua gian lận: Chỉ cộng watched_ms dựa trên thời gian thực tế đã trôi qua
   * (tối đa tốc độ phát 2x + sai số mạng), đồng thời vẫn tính thời gian xem hợp lệ
   * khi người học tua trước hoặc bấm chuyển cảnh rồi quay lại xem bù.
   */
  async reportProgress(
    claims: BffClaims,
    input: { microContentId: string; positionMs: number; playedMs?: number },
  ) {
    const item = await this.prisma.micro_contents.findFirst({
      where: { micro_content_id: input.microContentId, deleted_at: null },
    });
    if (!item) {
      throw new NotFoundException('Micro content not found');
    }
    await this.authz.assertCourseAccess(
      claims,
      item.course_id,
      MC_PARTICIPANT_ROLES,
    );

    const videoDurationMs = item.video_duration_ms || 60000;
    const now = new Date();
    const rawPosMs = Math.max(0, Math.round(Number(input.positionMs) || 0));
    const hasPlayedMs =
      typeof input.playedMs === 'number' && Number.isFinite(input.playedMs);
    const requestedPlayedMs = hasPlayedMs
      ? Math.max(0, Math.round(input.playedMs as number))
      : undefined;

    const existing = await this.prisma.micro_content_progress.findUnique({
      where: {
        micro_content_id_user_id: {
          micro_content_id: input.microContentId,
          user_id: claims.sub,
        },
      },
    });

    let newWatchedMs = 0;
    let newMaxPosMs = rawPosMs;

    if (existing) {
      const realElapsedMs = Math.max(
        0,
        now.getTime() - (existing.updated_at?.getTime() || now.getTime()),
      );
      // Hỗ trợ tốc độ phát tới 2x (+10% sai số mạng giữa các heartbeat)
      const maxAllowedIncrementMs = Math.round(realElapsedMs * 2.2);

      // Khi client gửi playedMs (chỉ tính thời lượng phát liên tục, bỏ qua bước tua),
      // cộng tiến độ kể cả khi positionMs <= max_position_ms (quay lại xem bù).
      // Fallback sang forwardDelta theo max_position_ms nếu không có playedMs.
      const candidateDeltaMs =
        requestedPlayedMs !== undefined
          ? requestedPlayedMs
          : Math.max(0, rawPosMs - existing.max_position_ms);
      const actualIncrementMs = Math.min(
        maxAllowedIncrementMs,
        candidateDeltaMs,
      );

      newWatchedMs = Math.min(
        videoDurationMs,
        existing.watched_ms + actualIncrementMs,
      );
      newMaxPosMs = Math.max(existing.max_position_ms, rawPosMs);
    } else {
      // Lần đầu tiên ghi nhận, tối đa 15 giây
      const initialMs =
        requestedPlayedMs !== undefined ? requestedPlayedMs : rawPosMs;
      newWatchedMs = Math.min(videoDurationMs, Math.min(15000, initialMs));
      newMaxPosMs = rawPosMs;
    }

    const saved = await this.prisma.micro_content_progress.upsert({
      where: {
        micro_content_id_user_id: {
          micro_content_id: input.microContentId,
          user_id: claims.sub,
        },
      },
      create: {
        micro_content_id: input.microContentId,
        user_id: claims.sub,
        max_position_ms: newMaxPosMs,
        watched_ms: newWatchedMs,
        updated_at: now,
      },
      update: {
        max_position_ms: newMaxPosMs,
        watched_ms: newWatchedMs,
        updated_at: now,
      },
    });

    const watchedPercent = Math.min(
      100,
      Math.round((saved.watched_ms / (videoDurationMs || 1)) * 100),
    );
    const unlocked =
      item.required_watch_percent === 0 ||
      watchedPercent >= item.required_watch_percent;

    return {
      watchedPercent,
      watchedMs: saved.watched_ms,
      maxPositionMs: saved.max_position_ms,
      requiredWatchPercent: item.required_watch_percent,
      unlocked,
      checkpointResponses: Array.isArray(saved.checkpoint_responses)
        ? saved.checkpoint_responses
        : [],
    };
  }

  /**
   * Lưu câu trả lời của người học tại điểm dừng dự đoán (In-Video Checkpoint).
   * Giữ lại `first_selected_index` và `first_is_correct` cho lần đoán đầu tiên
   * để giảng viên thống kê đúng mức độ khó của cảnh ngay cả khi người học chọn lại.
   */
  async recordCheckpointResponse(
    claims: BffClaims,
    input: {
      microContentId: string;
      sceneIndex: number;
      selectedIndex: number;
      isCorrect: boolean;
    },
  ) {
    const item = await this.prisma.micro_contents.findFirst({
      where: { micro_content_id: input.microContentId, deleted_at: null },
    });
    if (!item) {
      throw new NotFoundException('Micro content not found');
    }
    await this.authz.assertCourseAccess(
      claims,
      item.course_id,
      MC_PARTICIPANT_ROLES,
    );

    const sceneIndex = Math.max(0, Math.trunc(Number(input.sceneIndex) || 0));
    const selectedIndex = Math.max(
      0,
      Math.trunc(Number(input.selectedIndex) || 0),
    );
    const isCorrect = Boolean(input.isCorrect);
    const now = new Date();
    const answeredAt = now.toISOString();

    const existing = await this.prisma.micro_content_progress.findUnique({
      where: {
        micro_content_id_user_id: {
          micro_content_id: input.microContentId,
          user_id: claims.sub,
        },
      },
    });

    type StoredCheckpointRow = {
      scene_index: number;
      selected_index: number;
      is_correct: boolean;
      first_selected_index: number;
      first_is_correct: boolean;
      answered_at: string;
    };

    const currentRows: StoredCheckpointRow[] = Array.isArray(
      existing?.checkpoint_responses,
    )
      ? (existing.checkpoint_responses as unknown[]).filter(
          (r): r is StoredCheckpointRow =>
            Boolean(r) &&
            typeof r === 'object' &&
            typeof (r as { scene_index?: unknown }).scene_index === 'number',
        )
      : [];

    const prevEntry = currentRows.find((r) => r.scene_index === sceneIndex);
    const nextEntry: StoredCheckpointRow = {
      scene_index: sceneIndex,
      selected_index: selectedIndex,
      is_correct: isCorrect,
      first_selected_index: prevEntry
        ? prevEntry.first_selected_index
        : selectedIndex,
      first_is_correct: prevEntry ? prevEntry.first_is_correct : isCorrect,
      answered_at: answeredAt,
    };

    const merged = [
      ...currentRows.filter((r) => r.scene_index !== sceneIndex),
      nextEntry,
    ].sort((a, b) => a.scene_index - b.scene_index);

    const saved = await this.prisma.micro_content_progress.upsert({
      where: {
        micro_content_id_user_id: {
          micro_content_id: input.microContentId,
          user_id: claims.sub,
        },
      },
      create: {
        micro_content_id: input.microContentId,
        user_id: claims.sub,
        max_position_ms: 0,
        watched_ms: 0,
        checkpoint_responses: merged as unknown as Prisma.InputJsonValue,
        updated_at: now,
      },
      update: {
        checkpoint_responses: merged as unknown as Prisma.InputJsonValue,
        updated_at: now,
      },
    });

    return {
      saved: true,
      sceneIndex,
      isCorrect,
      checkpointResponses: Array.isArray(saved.checkpoint_responses)
        ? saved.checkpoint_responses
        : merged,
    };
  }

  /**
   * Nộp bài kiểm tra củng cố kiến thức:
   * 1. Kiểm tra quyền learner và trạng thái PUBLISHED.
   * 2. Bắt buộc xem đủ thời lượng video (server-side validation).
   * 3. Chấm điểm 4 loại câu hỏi ngay lập tức; câu tự luận đánh dấu PENDING.
   * 4. Ghi attempt và answers trong một transaction.
   * 5. Chỉ trả về đáp án và giải thích sau khi đã nộp bài thành công.
   */
  async submit(
    claims: BffClaims,
    input: { microContentId: string; answers: SubmitAnswerInput[] },
  ) {
    const item = await this.prisma.micro_contents.findFirst({
      where: { micro_content_id: input.microContentId, deleted_at: null },
    });
    if (!item) {
      throw new NotFoundException('Micro content not found');
    }
    if (item.status !== 'PUBLISHED') {
      throw new BadRequestException('Micro content chưa được xuất bản.');
    }
    await this.authz.assertCourseAccess(claims, item.course_id, [
      COURSE_ROLES.LEARNER,
    ]);

    // 1. Kiểm tra điều kiện xem video phía server
    if (item.required_watch_percent > 0) {
      const progress = await this.prisma.micro_content_progress.findUnique({
        where: {
          micro_content_id_user_id: {
            micro_content_id: input.microContentId,
            user_id: claims.sub,
          },
        },
      });

      const videoDurationMs = item.video_duration_ms || 60000;
      const watchedPercent = progress
        ? Math.min(
            100,
            Math.round((progress.watched_ms / videoDurationMs) * 100),
          )
        : 0;

      if (watchedPercent < item.required_watch_percent) {
        throw new BadRequestException(
          `Bạn cần xem ít nhất ${item.required_watch_percent}% thời lượng video để nộp bài. Hiện tại bạn đã xem ${watchedPercent}%.`,
        );
      }
    }

    // 2. Tải tất cả câu hỏi của bài học
    const questions = await this.prisma.micro_content_questions.findMany({
      where: { micro_content_id: input.microContentId, deleted_at: null },
      orderBy: { position: 'asc' },
    });

    if (questions.length === 0) {
      throw new BadRequestException('Bài học này chưa có câu hỏi nào.');
    }

    const answerMap = new Map(
      input.answers.map((a) => [a.questionId, a.chosenAnswer]),
    );
    if (
      questions.length !== input.answers.length ||
      questions.some((q) => !answerMap.has(q.question_id))
    ) {
      throw new BadRequestException(
        'Vui lòng trả lời đầy đủ tất cả các câu hỏi.',
      );
    }

    // 3. Chấm từng câu hỏi
    const gradedList = questions.map((q) => {
      const chosen = answerMap.get(q.question_id);
      const grade = gradeAnswer(
        { type: q.type, correct_answer: q.correct_answer },
        chosen,
      );

      const isEssay = q.type === 'SHORT_ANSWER';
      const essayGradingInput = isEssay
        ? gradingInput({
            type: q.type,
            question: q.question,
            correct_answer: q.correct_answer,
          })
        : null;

      return {
        questionId: q.question_id,
        position: q.position,
        type: q.type,
        question: q.question,
        options: q.options,
        correctAnswer: q.correct_answer,
        explanation: q.explanation,
        chosenAnswer: chosen,
        score: grade.score,
        isCorrect: grade.isCorrect,
        pending: grade.pending,
        gradingStatus: grade.pending ? 'PENDING' : 'GRADED',
        gradingInput: essayGradingInput,
      };
    });

    const totalScore = submissionScore(gradedList.map((g) => g.score));
    const passed = totalScore >= item.passing_score;
    const hasPending = gradedList.some((g) => g.pending);
    const overallGradingStatus = hasPending ? 'PENDING' : 'GRADED';

    // 4. Lưu lượt nộp và kết quả vào DB trọn gói
    const attempt = await this.prisma.$transaction(async (tx) => {
      const createdAttempt = await tx.micro_content_attempts.create({
        data: {
          micro_content_id: input.microContentId,
          user_id: claims.sub,
          score: totalScore,
          passed,
          grading_status: overallGradingStatus,
          submitted_at: new Date(),
        },
      });

      const pendingAnswers: Parameters<
        typeof microContentGradingEvent
      >[0]['answers'] = [];
      for (const g of gradedList) {
        const createdAns = await tx.micro_content_answers.create({
          data: {
            attempt_id: createdAttempt.attempt_id,
            question_id: g.questionId,
            chosen_answer: g.chosenAnswer as Prisma.InputJsonValue,
            score: g.score,
            is_correct: g.isCorrect,
            grading_status: g.gradingStatus,
            grading_input: g.gradingInput as Prisma.InputJsonValue,
          },
        });
        if (g.pending && g.gradingInput && createdAns?.answer_id) {
          pendingAnswers.push({
            answerId: createdAns.answer_id,
            gradingInput: g.gradingInput,
            chosenAnswer: g.chosenAnswer ?? null,
          });
        }
      }

      if (hasPending && pendingAnswers.length > 0) {
        await tx.outbox_events.create({
          data: microContentGradingEvent({
            attemptId: createdAttempt.attempt_id,
            courseId: item.course_id,
            microContentId: item.micro_content_id,
            answers: pendingAnswers,
          }),
        });
      }

      return createdAttempt;
    });

    // 5. Trả kết quả chi tiết kèm đáp án và giải thích cho từng câu
    return {
      attemptId: attempt.attempt_id,
      score: totalScore,
      passed,
      passingScore: item.passing_score,
      gradingStatus: overallGradingStatus,
      submittedAt: attempt.submitted_at,
      questions: gradedList.map((g) => ({
        questionId: g.questionId,
        position: g.position,
        type: g.type,
        question: g.question,
        options: g.options,
        chosenAnswer: g.chosenAnswer,
        correctAnswer: g.correctAnswer,
        explanation: g.explanation,
        score: g.score,
        isCorrect: g.isCorrect,
        gradingStatus: g.gradingStatus,
      })),
    };
  }

  /**
   * Lấy kết quả của một attempt cụ thể.
   */
  async getResult(claims: BffClaims, input: { attemptId: string }) {
    const attempt = await this.prisma.micro_content_attempts.findUnique({
      where: { attempt_id: input.attemptId },
      include: {
        micro_contents: true,
        answers: {
          include: { question: true },
          orderBy: { question: { position: 'asc' } },
        },
      },
    });

    if (!attempt) {
      throw new NotFoundException('Không tìm thấy kết quả lượt làm bài.');
    }

    const isOwner = attempt.user_id === claims.sub;
    const isStaff =
      claims.scope === 'admin' ||
      claims.roles?.some((r) => MC_CLAIM_STAFF_ROLES.includes(r));

    if (!isOwner && !isStaff) {
      throw new ForbiddenException('Bạn không có quyền xem kết quả này.');
    }

    return {
      attemptId: attempt.attempt_id,
      microContentId: attempt.micro_content_id,
      score: attempt.score,
      passed: attempt.passed,
      passingScore: attempt.micro_contents.passing_score,
      gradingStatus: attempt.grading_status,
      submittedAt: attempt.submitted_at,
      questions: attempt.answers.map((a) => ({
        questionId: a.question_id,
        position: a.question.position,
        type: a.question.type,
        question: a.question.question,
        options: a.question.options,
        chosenAnswer: a.chosen_answer,
        correctAnswer: a.question.correct_answer,
        explanation: a.question.explanation,
        score: a.score,
        isCorrect: a.is_correct,
        gradingStatus: a.grading_status,
        feedback: a.feedback,
      })),
    };
  }

  /**
   * Lịch sử các lần làm bài của người học (làm lại không giới hạn).
   */
  async listAttempts(claims: BffClaims, input: { microContentId: string }) {
    const isStaff =
      claims.scope === 'admin' ||
      claims.roles?.some((r) => MC_CLAIM_STAFF_ROLES.includes(r));

    const attempts = await this.prisma.micro_content_attempts.findMany({
      where: {
        micro_content_id: input.microContentId,
        ...(!isStaff ? { user_id: claims.sub } : {}),
      },
      orderBy: { submitted_at: 'desc' },
      select: {
        attempt_id: true,
        score: true,
        passed: true,
        grading_status: true,
        submitted_at: true,
        user_id: true,
      },
    });

    return { attempts };
  }
}
