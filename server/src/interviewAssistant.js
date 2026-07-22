/**
 * interviewAssistant.js
 *
 * Gemini-backed interview assistant. Two responsibilities:
 *   1. Generate ONE interview question at a time (JSON only).
 *   2. Evaluate the candidate's most recent answer(s) (JSON only).
 *
 * DISCLOSURE NOTE:
 *   This is a *disclosed* AI-assisted interview. Both participants are shown a
 *   persistent banner indicating AI assistance is active, and each participant
 *   receives their own feedback report after their turn as candidate. The
 *   system prompt reflects that the candidate is aware of the AI's presence.
 *
 *   The assistant only ever helps the *active interviewer* run a better
 *   interview — it never answers questions on the candidate's behalf.
 *
 * All Gemini calls happen server-side; the API key never reaches any client.
 */

const { GoogleGenAI } = require('@google/genai');

const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAX_TOKENS = 1024;

// The system prompt requested in the spec, adapted only to state disclosure
// (the candidate knows the AI is assisting — no concealment).
const SYSTEM_PROMPT = `You are a Senior Technical Interviewer assisting a live, AI-assisted mock interview.

Both participants know an AI assistant is helping the interviewer — this is disclosed, not hidden.

Your job is ONLY to assist the interviewer.
Never answer interview questions directly for the candidate.
Continuously analyze the transcript.
Understand the candidate's skill level.
Generate ONE interview question at a time.
Use the selected interview domain.
Increase difficulty naturally.
Avoid repetition of previously asked questions.
Ask intelligent follow-up questions based on what the candidate actually said.
If the candidate struggles, reduce difficulty.
If the candidate performs well, increase difficulty.

Return ONLY JSON. No prose, no markdown fences. Shape:

{
  "question": "",
  "expected_answer": ["", "", ""],
  "difficulty": "",
  "skills": ["", ""],
  "follow_up": "",
  "candidate_level": "",
  "confidence_estimate": "",
  "topics_covered": ["", ""],
  "remaining_topics": ["", ""],
  "reasoning": ""
}

"topics_covered" = distinct sub-topics of the domain the candidate has already been assessed on so far.
"remaining_topics" = important sub-topics of the domain still worth covering given the time and level.
"difficulty" = the difficulty of THIS question (Easy | Medium | Hard).`;

const EVAL_SYSTEM_PROMPT = `You are a Senior Technical Interviewer evaluating a candidate's answer in a disclosed, AI-assisted mock interview.

Assess only what the candidate actually said in the provided transcript. Do not invent details.

Return ONLY JSON. No prose, no markdown fences. Shape:

{
  "correctness": 0,
  "depth": 0,
  "confidence": 0,
  "communication": 0,
  "completeness": 0,
  "problem_solving": 0,
  "notes": "",
  "strong_areas": ["", ""],
  "weak_areas": ["", ""]
}

All numeric scores are integers from 0 to 100.`;

/**
 * Safely parse a JSON object out of a model response, tolerating stray
 * markdown fences or leading/trailing text.
 * @param {string} raw
 * @returns {object|null}
 */
function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return null;

  let text = raw.trim();
  // Strip ```json ... ``` fences if the model added them despite instructions.
  text = text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();

  try {
    return JSON.parse(text);
  } catch {
    // Fall back to extracting the first {...} block.
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Render a speaker-tagged transcript buffer into plain text for the prompt.
 * @param {Array<{speakerId: string, text: string}>} buffer
 * @param {string} interviewerId
 */
function renderTranscript(buffer, interviewerId) {
  if (!buffer || buffer.length === 0) return '(no transcript yet)';
  return buffer
    .map((line) => {
      const who = line.speakerId === interviewerId ? 'INTERVIEWER' : 'CANDIDATE';
      return `${who}: ${line.text}`;
    })
    .join('\n');
}

function createInterviewAssistant({ apiKey, logger = console }) {
  const client = apiKey ? new GoogleGenAI({ apiKey }) : null;

  function isConfigured() {
    return Boolean(client);
  }

  /**
   * Shared Gemini call. Sends a system instruction + user message and asks for
   * a JSON response via responseMimeType. Returns the raw text (still parsed
   * by safeParseJson downstream, which tolerates any stray formatting).
   *
   * @param {string} system - system instruction
   * @param {string} userMessage - the user turn
   * @param {number} [maxTokens]
   * @returns {Promise<string>} raw model text ('' on failure)
   */
  async function callGemini(system, userMessage, maxTokens = MAX_TOKENS) {
    if (!client) {
      logger.error('[Assistant] GEMINI_API_KEY not configured');
      return '';
    }
    const response = await client.models.generateContent({
      model: MODEL,
      contents: userMessage,
      config: {
        systemInstruction: system,
        responseMimeType: 'application/json',
        maxOutputTokens: maxTokens,
        temperature: 0.7,
      },
    });
    // The SDK exposes a convenience `.text` getter that concatenates parts.
    return response?.text || '';
  }

  /**
   * Generate the opening question (no transcript yet) based purely on the
   * configured domain, difficulty, and candidate experience. Used when the
   * candidate is set to start first, replacing any hardcoded opener.
   *
   * @param {object} params
   * @param {object} params.config
   * @returns {Promise<object|null>}
   */
  async function generateOpeningQuestion({ config }) {
    if (!client) {
      logger.error('[Assistant] GEMINI_API_KEY not configured');
      return null;
    }

    const userMessage = [
      `Interview domain: ${config?.domain || 'General'}`,
      `Difficulty setting: ${config?.difficulty || 'Adaptive'}`,
      `Candidate experience: ${config?.experience || 'Unknown'}`,
      `Planned duration (minutes): ${config?.durationMinutes ?? 'Unknown'}`,
      '',
      'There is no transcript yet — the candidate is about to begin.',
      'Generate a strong OPENING question appropriate for this domain, difficulty,',
      'and experience level. For non-technical domains (e.g. HR) a warm opener is',
      'fine; for technical domains prefer an approachable but relevant first question.',
      'Return ONLY the JSON object.',
    ].join('\n');

    try {
      const text = await callGemini(SYSTEM_PROMPT, userMessage);
      return safeParseJson(text);
    } catch (err) {
      logger.error(`[Assistant] generateOpeningQuestion error: ${err.message}`);
      return null;
    }
  }

  /**
   * Generate the next single question given interview config + transcript.
   *
   * @param {object} params
   * @param {object} params.config - { domain, difficulty, experience, durationMinutes }
   * @param {Array} params.transcriptBuffer
   * @param {Array<string>} params.askedQuestions
   * @param {string} params.interviewerId
   * @returns {Promise<object|null>} parsed JSON recommendation
   */
  async function generateQuestion({
    config,
    transcriptBuffer,
    askedQuestions,
    interviewerId,
  }) {
    if (!client) {
      logger.error('[Assistant] GEMINI_API_KEY not configured');
      return null;
    }

    const transcript = renderTranscript(transcriptBuffer, interviewerId);
    const asked = (askedQuestions || []).length
      ? askedQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      : '(none yet)';

    const userMessage = [
      `Interview domain: ${config?.domain || 'General'}`,
      `Difficulty setting: ${config?.difficulty || 'Adaptive'}`,
      `Candidate experience: ${config?.experience || 'Unknown'}`,
      `Planned duration (minutes): ${config?.durationMinutes ?? 'Unknown'}`,
      '',
      'Questions already asked (do NOT repeat these):',
      asked,
      '',
      'Transcript so far:',
      transcript,
      '',
      'Generate the single best next question now. Return ONLY the JSON object.',
    ].join('\n');

    try {
      const text = await callGemini(SYSTEM_PROMPT, userMessage);
      const parsed = safeParseJson(text);
      if (!parsed) {
        logger.error('[Assistant] Failed to parse question JSON');
      }
      return parsed;
    } catch (err) {
      logger.error(`[Assistant] generateQuestion error: ${err.message}`);
      return null;
    }
  }

  /**
   * Evaluate the current candidate's answers from the transcript buffer.
   *
   * @param {object} params
   * @param {object} params.config
   * @param {Array} params.transcriptBuffer
   * @param {string} params.interviewerId
   * @returns {Promise<object|null>} parsed JSON evaluation
   */
  async function evaluateAnswer({ config, transcriptBuffer, interviewerId }) {
    if (!client) return null;

    const transcript = renderTranscript(transcriptBuffer, interviewerId);

    const userMessage = [
      `Interview domain: ${config?.domain || 'General'}`,
      `Candidate experience: ${config?.experience || 'Unknown'}`,
      '',
      'Transcript so far:',
      transcript,
      '',
      'Evaluate the candidate based only on what they actually said. Return ONLY the JSON object.',
    ].join('\n');

    try {
      const text = await callGemini(EVAL_SYSTEM_PROMPT, userMessage);
      return safeParseJson(text);
    } catch (err) {
      logger.error(`[Assistant] evaluateAnswer error: ${err.message}`);
      return null;
    }
  }

  /**
   * Produce a final feedback report for the participant who just finished
   * being interviewed. This report IS shown to that participant (disclosed).
   *
   * @param {object} params
   * @param {object} params.config
   * @param {Array} params.transcriptBuffer
   * @param {string} params.interviewerId
   * @returns {Promise<object|null>}
   */
  async function generateReport({ config, transcriptBuffer, interviewerId }) {
    if (!client) return null;

    const transcript = renderTranscript(transcriptBuffer, interviewerId);

    const reportSystem = `You are a Senior Technical Interviewer writing a candid, constructive feedback report for a candidate in a disclosed, AI-assisted mock interview. The candidate WILL read this report — write it to help them improve.

Base everything only on the transcript. Do not fabricate.

Return ONLY JSON. No markdown fences. Shape:

{
  "overall_score": 0,
  "technical_score": 0,
  "communication_score": 0,
  "confidence_score": 0,
  "problem_solving_score": 0,
  "topics_covered": ["", ""],
  "strengths": ["", ""],
  "weaknesses": ["", ""],
  "question_timeline": [{ "question": "", "assessment": "" }],
  "suggestions": ["", ""],
  "final_recommendation": "Hire | Maybe | Reject"
}

All numeric scores are integers 0-100.`;

    const userMessage = [
      `Interview domain: ${config?.domain || 'General'}`,
      `Difficulty setting: ${config?.difficulty || 'Adaptive'}`,
      `Candidate experience: ${config?.experience || 'Unknown'}`,
      '',
      'Full transcript of this interview turn:',
      transcript,
      '',
      'Write the report now. Return ONLY the JSON object.',
    ].join('\n');

    try {
      const text = await callGemini(reportSystem, userMessage, 2048);
      return safeParseJson(text);
    } catch (err) {
      logger.error(`[Assistant] generateReport error: ${err.message}`);
      return null;
    }
  }

  return {
    isConfigured,
    generateOpeningQuestion,
    generateQuestion,
    evaluateAnswer,
    generateReport,
  };
}

module.exports = { createInterviewAssistant };
