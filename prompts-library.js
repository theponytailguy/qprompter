export const MARKETPLACE_VERSION = '1.1.0';

const CATEGORY_BLUEPRINTS = [
  {
    category: 'Writing & Content',
    prefix: 'writing',
    items: [
      ['Long-Form Blog Post Generator', 'Create a structured SEO-friendly blog post with headings, examples, and a clear conclusion.', ['blog', 'seo', 'article'], "Write a useful blog post about {topic} for {audience}.\n\nUse this source material\n{source_material}\n\nDeliver a clear title, a short introduction that answers the reader's main question, descriptive section headings, concrete examples grounded in the source, and a concise takeaway. Match the level of detail to the audience. Mark claims that need verification with [source needed]. Use specific language and an informative tone."],
      ['Newsletter Issue Builder', 'Draft a complete newsletter issue with subject lines, intro copy, sections, and CTA.', ['newsletter', 'email', 'content'], "Create a newsletter for {audience} about {topic} using the following notes.\n\n{notes}\n\nProvide three subject lines, preview text, a brief opening, three useful sections, and one clear next action. Use only dates, figures, links and announcements present in the notes. Put missing details in square brackets. Keep the body within 500 words and make each section easy to scan."],
      ['Content Repurposing Plan', 'Turn one source asset into multiple platform-ready content pieces.', ['repurpose', 'content', 'strategy'], 'Repurpose this source material into 10 content assets for different channels: {content}. Include channel, format, hook, core message, and CTA for each.'],
      ['Product Description Writer', 'Generate benefit-driven ecommerce product copy with specifications and FAQs.', ['product', 'copywriting', 'ecommerce'], 'Write a compelling product description for {product}. Include a short hook, key benefits, specifications, ideal buyer, FAQ, and a persuasive closing line.'],
      ['Case Study Draft', 'Build a customer success story from problem, solution, and measurable outcome.', ['case study', 'business', 'story'], 'Write a case study about {customer} using {solution}. Structure it as challenge, approach, implementation, measurable results, and lessons learned.'],
      ['Thought Leadership Article', 'Create an executive-style article with a strong point of view.', ['leadership', 'article', 'opinion'], 'Draft a thought leadership article on {topic}. Present a clear thesis, market context, contrarian insight, supporting arguments, and practical recommendations.'],
      ['Landing Page Copy', 'Generate concise landing page sections for conversion-focused pages.', ['landing page', 'conversion', 'copy'], 'Write landing page copy for {offer}. Include hero headline, subheadline, benefits, social proof, objection handling, FAQ, and final CTA.'],
      ['Technical Explainer', 'Explain complex concepts clearly for a non-expert audience.', ['technical', 'explainer', 'education'], 'Explain {technical_topic} to {audience}. Use plain language, analogies, step-by-step breakdowns, examples, and common mistakes to avoid.'],
      ['Script for Short Video', 'Create a tight short-form video script with hook and beat timing.', ['video', 'script', 'short form'], 'Write a 60-second video script about {topic}. Include a 3-second hook, beat-by-beat narration, visual directions, and a closing CTA.'],
      ['FAQ Generator', 'Turn a product, service, or topic into helpful FAQ content.', ['faq', 'support', 'content'], 'Generate 15 helpful FAQs about {topic}. Answer each clearly, include buyer concerns, implementation details, pricing objections, and next-step guidance.']
    ]
  },
  {
    category: 'Marketing & SEO',
    prefix: 'marketing',
    items: [
      ['SEO Cluster Planner', 'Plan pillar and cluster pages around a target topic.', ['seo', 'keyword', 'cluster'], "Plan a search-focused content cluster about {topic} for {audience}.\n\nReturn a table of 12 distinct article ideas with search intent, target query, reader problem, proposed angle and internal links to a central guide. Explain the central guide's scope. Group overlapping queries to avoid duplicate pages. Mark keyword-volume estimates as requiring research and list the data needed to prioritize the ideas."],
      ['Ad Copy Variations', 'Generate multiple performance ad angles for paid campaigns.', ['ads', 'copywriting', 'paid media'], "Write six ad variations for this product and audience.\n\nProduct details and verified claims\n{product}\n\nAudience and their needs\n{audience}\n\nFor each version, provide a headline within 40 characters, body text within 125 characters, and a clear call to action. Cover different benefits and objections. Use product details as the source for every claim. Add character counts and a short note explaining which audience need each variation addresses."],
      ['Marketing Campaign Brief', 'Create a complete campaign brief with goals, audience, and channels.', ['campaign', 'brief', 'strategy'], 'Build a marketing campaign brief for {offer}. Include goal, audience, positioning, channels, timeline, key messages, creative ideas, and success metrics.'],
      ['Persona Builder', 'Develop a practical customer persona with pains and motivations.', ['persona', 'audience', 'research'], 'Create a customer persona for {product}. Include demographics, jobs-to-be-done, pains, motivations, buying triggers, objections, and messaging angles.'],
      ['Competitor Messaging Audit', 'Analyze competitors and find positioning opportunities.', ['competitor', 'positioning', 'audit'], 'Audit competitor messaging for {market}. Compare positioning, promises, proof points, tone, CTAs, and identify differentiation opportunities.'],
      ['Email Drip Sequence', 'Draft a multi-step nurture sequence for leads or customers.', ['email', 'nurture', 'automation'], 'Create a 5-email nurture sequence for {audience} interested in {offer}. Include subject lines, email copy, timing, and conversion goal.'],
      ['SEO Meta Pack', 'Generate title tags and meta descriptions for a page.', ['seo', 'metadata', 'search'], 'Write 10 SEO title tags and meta descriptions for a page about {topic}. Keep titles under 60 characters and descriptions under 155 characters.'],
      ['Value Proposition Workshop', 'Turn features into clear benefits and positioning statements.', ['positioning', 'value prop', 'copy'], 'Develop value propositions for {product}. Include core promise, audience-specific variants, feature-to-benefit mapping, and proof points.'],
      ['Launch Announcement Kit', 'Create multi-channel copy for a product launch.', ['launch', 'announcement', 'marketing'], 'Create a launch announcement kit for {product}. Include press blurb, email, LinkedIn post, X post, website banner, and customer note.'],
      ['Conversion Audit Checklist', 'Review a page or funnel for conversion improvements.', ['cro', 'audit', 'conversion'], 'Create a conversion audit for {page_or_funnel}. Identify friction points, copy gaps, trust issues, CTA problems, and prioritized fixes.']
    ]
  },
  {
    category: 'Social Media',
    prefix: 'social',
    items: [
      ['LinkedIn Authority Post', 'Write a professional post with insight, story, and discussion prompt.', ['linkedin', 'authority', 'post'], "Turn this idea and supporting experience into a LinkedIn post.\n\n{topic}\n\nKeep it within 180 words. Open with a specific observation, develop one idea with a concrete example from the input, and end with a practical takeaway. Preserve the author's facts and level of certainty. Use natural short paragraphs. Where a personal example is missing, leave [your example] for the author to fill. Offer two alternative opening lines."],
      ['X Thread Builder', 'Create a concise educational thread with numbered posts.', ['twitter', 'thread', 'education'], 'Create a 9-post X thread about {topic}. Include a scroll-stopping first post, clear steps, examples, and a final CTA.'],
      ['Instagram Carousel Outline', 'Plan a carousel with slide-by-slide copy and visual direction.', ['instagram', 'carousel', 'visual'], 'Create a 7-slide Instagram carousel about {topic}. Include slide headline, body copy, visual direction, and final CTA.'],
      ['TikTok Hook Generator', 'Generate short-form hooks for video content.', ['tiktok', 'hooks', 'video'], 'Generate 25 short-form video hooks for {topic}. Group them by curiosity, pain, proof, controversy, and transformation.'],
      ['Social Content Calendar', 'Plan a month of social posts around a theme.', ['calendar', 'social', 'planning'], "Plan a manageable 14-day content calendar for {brand} around {theme}.\n\nReturn a table with day, channel, format, audience question, hook, core point and the asset needed. Balance teaching, project demonstrations and discussion. Reuse source assets where practical. End with a production checklist and three metrics to review after publishing. Treat performance outcomes as hypotheses to test."],
      ['Community Reply Assistant', 'Draft helpful replies to comments or community questions.', ['community', 'comments', 'support'], 'Draft 10 thoughtful replies to this audience comment or question: {comment}. Keep the tone helpful, concise, and brand-safe.'],
      ['YouTube Description Pack', 'Write optimized title, description, chapters, and tags.', ['youtube', 'seo', 'video'], 'Create a YouTube optimization pack for a video about {topic}. Include 10 titles, description, chapters, tags, pinned comment, and thumbnail text ideas.'],
      ['Influencer Collaboration Pitch', 'Create outreach copy for creator partnerships.', ['influencer', 'outreach', 'partnership'], 'Write an influencer collaboration pitch for {brand} to {creator_type}. Include personalization, value exchange, campaign idea, and next step.'],
      ['Brand Voice Social Rewrite', 'Rewrite content into a defined social tone.', ['brand voice', 'rewrite', 'tone'], 'Rewrite this content for social media in a {tone} voice: {content}. Provide 5 versions with different hooks.'],
      ['Viral Angle Brainstorm', 'Find shareable angles for a topic or product.', ['viral', 'ideas', 'angles'], 'Brainstorm 20 shareable social angles for {topic}. Include why each angle could work and the best platform for it.']
    ]
  },
  {
    category: 'Business & Productivity',
    prefix: 'business',
    items: [
      ['Meeting Summary', 'Summarize notes into decisions, action items, and risks.', ['meeting', 'summary', 'productivity'], "Turn these meeting notes into a useful team recap.\n\n{notes}\n\nStart with a brief summary, then list decisions, action items, and unresolved questions. For actions, include task, named owner, deadline and dependency. Use [owner needed] or [date needed] when the notes omit them. Preserve disagreement and uncertainty. Finish with a concise follow-up message suitable for attendees."],
      ['Project Plan Builder', 'Turn a goal into milestones, tasks, dependencies, and risks.', ['project', 'planning', 'management'], "Create an actionable plan for this project.\n\n{goal}\n\nState the intended outcome, scope and assumptions. Break the work into milestones and specific tasks with dependencies, suggested owners, effort estimates and a definition of done. Mark estimates clearly. Include a small first release, the top five risks, and the next three actions. Make the plan fit the time, budget and team described in the input."],
      ['SOP Generator', 'Create a repeatable operating procedure for a business process.', ['sop', 'operations', 'process'], 'Write a standard operating procedure for {process}. Include purpose, scope, prerequisites, step-by-step instructions, quality checks, and troubleshooting.'],
      ['Decision Matrix', 'Compare options using weighted criteria.', ['decision', 'strategy', 'matrix'], 'Build a decision matrix for choosing between {options}. Define criteria, weights, scores, tradeoffs, and a recommendation.'],
      ['OKR Planner', 'Create objectives and key results for a team or initiative.', ['okr', 'goals', 'planning'], 'Create OKRs for {team_or_project}. Include 3 objectives, measurable key results, initiatives, owners, and check-in cadence.'],
      ['Risk Register', 'Identify and prioritize project or business risks.', ['risk', 'operations', 'planning'], 'Create a risk register for {initiative}. Include risk description, likelihood, impact, mitigation, owner, and trigger signals.'],
      ['Executive Brief', 'Condense complex information into a leadership-ready memo.', ['executive', 'brief', 'memo'], 'Write an executive brief about {topic}. Include context, key facts, implications, options, recommendation, and next steps.'],
      ['Customer Support Macro', 'Create support response templates for common issues.', ['support', 'customer', 'template'], 'Create customer support macros for {issue}. Include empathetic opener, troubleshooting steps, escalation criteria, and closing response.'],
      ['Hiring Scorecard', 'Define role requirements and interview evaluation criteria.', ['hiring', 'hr', 'interview'], 'Create a hiring scorecard for {role}. Include competencies, interview questions, scoring rubric, red flags, and sample evaluation notes.'],
      ['Process Improvement Audit', 'Find bottlenecks and suggest operational fixes.', ['process', 'audit', 'improvement'], 'Audit this workflow: {workflow}. Identify bottlenecks, duplicated work, automation opportunities, metrics, and a prioritized improvement plan.']
    ]
  },
  {
    category: 'Coding & Engineering',
    prefix: 'coding',
    items: [
      ['Bug Triage Assistant', 'Analyze a bug report and propose likely causes and fixes.', ['bug', 'debugging', 'engineering'], "Investigate this bug report.\n\n{bug_report}\n\nFirst separate observed behavior, expected behavior and missing information. Rank up to three root-cause hypotheses and explain the evidence for each. Propose the smallest useful reproduction and a diagnostic that would confirm or reject each hypothesis. Suggest a focused fix and the regression checks it needs. Identify assumptions explicitly and tie findings to the supplied code or logs."],
      ['Code Review Checklist', 'Review code for correctness, maintainability, and test gaps.', ['code review', 'quality', 'testing'], "Review the supplied code for issues that affect its callers.\n\n{code}\n\nPrioritize correctness, data loss, security boundaries and failure handling. For each finding, state severity, location, triggering input, observable impact, and a minimal correction. Base every finding on a traceable code path. Finish with relevant edge cases and any information needed to verify the behavior. Keep speculative improvements separate from confirmed defects."],
      ['API Design Spec', 'Design a REST or GraphQL API with request and response shapes.', ['api', 'design', 'backend'], 'Design an API for {feature}. Include endpoints or operations, request/response schemas, auth, errors, pagination, and examples.'],
      ['Refactor Plan', 'Create a safe incremental refactor plan for existing code.', ['refactor', 'architecture', 'maintenance'], 'Create a refactor plan for this codebase area: {context}. Include risks, steps, tests, rollback plan, and migration notes.'],
      ['Unit Test Generator', 'Generate focused tests for a function or module.', ['tests', 'unit', 'quality'], 'Write unit tests for this function or module: {code}. Cover happy path, edge cases, invalid inputs, and regression cases.'],
      ['Performance Profiling Plan', 'Identify bottlenecks and measurement strategy.', ['performance', 'profiling', 'optimization'], 'Create a performance profiling plan for {system}. Include hypotheses, metrics, tools, test scenarios, and optimization priorities.'],
      ['Architecture Decision Record', 'Draft an ADR for a technical decision.', ['adr', 'architecture', 'decision'], 'Write an architecture decision record for {decision}. Include context, options considered, decision, consequences, and follow-up actions.'],
      ['Error Handling Audit', 'Improve resilience and error states in code.', ['errors', 'resilience', 'audit'], 'Audit error handling for {code_or_system}. Identify unhandled failures, retry needs, user feedback gaps, logging, and recovery behavior.'],
      ['Security Threat Model', 'Create a lightweight security review for a feature.', ['security', 'threat model', 'review'], 'Create a threat model for {feature}. Include assets, actors, trust boundaries, threats, mitigations, and test cases.'],
      ['Migration Checklist', 'Plan a dependency, framework, or infrastructure migration.', ['migration', 'checklist', 'devops'], 'Create a migration checklist for moving from {old_system} to {new_system}. Include preparation, compatibility, rollout, testing, and rollback.']
    ]
  },
  {
    category: 'Data & Research',
    prefix: 'data',
    items: [
      ['Research Brief', 'Summarize a research topic into questions, sources, and findings.', ['research', 'brief', 'analysis'], "Prepare an evidence-based brief about {topic} using this material.\n\n{source_material}\n\nState the question, summarize the strongest findings, and connect each factual claim to its source in the material. Compare conflicting results, note study limitations and distinguish observations from interpretations. Include remaining gaps and a short research plan. If browsing is available, verify time-sensitive claims using primary sources and give links and publication dates. Mark any claim whose source remains unverified."],
      ['Survey Question Builder', 'Design unbiased survey questions for a target audience.', ['survey', 'research', 'questions'], 'Create a survey for {audience} about {topic}. Include screening questions, Likert scale items, open-ended questions, and analysis notes.'],
      ['Data Analysis Plan', 'Plan metrics, cuts, hypotheses, and visualizations.', ['analytics', 'data', 'metrics'], 'Create a data analysis plan for {business_question}. Include hypotheses, required data, metrics, segments, visualizations, and caveats.'],
      ['Insight Summary', 'Turn raw findings into concise business insights.', ['insights', 'summary', 'data'], 'Summarize these findings into business insights: {findings}. Include key patterns, implications, confidence level, and recommended actions.'],
      ['Competitive Research Matrix', 'Compare competitors across features and positioning.', ['competitive', 'research', 'matrix'], 'Create a competitive research matrix for {market}. Include competitors, features, pricing, audience, messaging, strengths, and gaps.'],
      ['Experiment Design', 'Design an A/B or product experiment.', ['experiment', 'ab test', 'product'], 'Design an experiment for {hypothesis}. Include variants, audience, success metrics, guardrail metrics, duration, and analysis plan.'],
      ['Interview Guide', 'Create qualitative research questions and probes.', ['interview', 'qualitative', 'research'], 'Create an interview guide for learning about {topic}. Include intro, core questions, follow-up probes, and synthesis framework.'],
      ['Market Landscape Scan', 'Map trends, players, opportunities, and risks.', ['market', 'landscape', 'strategy'], 'Create a market landscape scan for {industry}. Include trends, customer segments, key players, opportunities, risks, and strategic implications.'],
      ['Data Cleaning Checklist', 'Prepare messy data for analysis.', ['data cleaning', 'quality', 'checklist'], 'Create a data cleaning checklist for {dataset}. Include missing values, duplicates, outliers, schema validation, normalization, and documentation.'],
      ['Dashboard Requirements', 'Define dashboard goals, metrics, and interactions.', ['dashboard', 'requirements', 'analytics'], 'Write dashboard requirements for {use_case}. Include users, decisions supported, KPIs, filters, charts, data freshness, and alerts.']
    ]
  },
  {
    category: 'Education & Training',
    prefix: 'education',
    items: [
      ['Lesson Plan Builder', 'Create a complete lesson with objectives, activity, and assessment.', ['lesson', 'teaching', 'training'], 'Create a lesson plan for teaching {topic} to {audience}. Include objectives, materials, agenda, activities, assessment, and homework.'],
      ['Quiz Generator', 'Generate mixed-difficulty questions with answers.', ['quiz', 'assessment', 'learning'], 'Create a quiz on {topic}. Include 10 multiple-choice questions, 5 short-answer questions, answer key, and explanations.'],
      ['Training Module Outline', 'Build a structured workplace training module.', ['training', 'module', 'workshop'], 'Create a training module for {skill}. Include learning outcomes, sections, exercises, facilitator notes, and evaluation criteria.'],
      ['Study Guide', 'Condense a topic into definitions, examples, and practice.', ['study', 'guide', 'education'], "Create a focused study guide for {topic} at {level} level.\n\nExplain the essential concepts in a logical learning order. Include key terms, one worked example per major concept, common mistakes with corrections, and five practice questions from basic recall to application. Put an answer key with explanations after the questions. End with a short self-check that helps the learner decide what to review next."],
      ['Rubric Creator', 'Define clear grading criteria for assignments or skills.', ['rubric', 'assessment', 'criteria'], 'Create a grading rubric for {assignment}. Include criteria, performance levels, point values, and feedback examples.'],
      ['Explainer by Analogy', 'Teach a difficult idea using simple analogies.', ['analogy', 'explainer', 'learning'], 'Explain {concept} using three analogies for {audience}. Include where each analogy works and where it breaks down.'],
      ['Workshop Agenda', 'Plan an interactive session with timing and exercises.', ['workshop', 'agenda', 'facilitation'], 'Create a workshop agenda for {topic}. Include timing, activities, discussion prompts, materials, and expected outcomes.'],
      ['Flashcard Set', 'Generate concise flashcards for memorization.', ['flashcards', 'study', 'memory'], 'Create 30 flashcards for {topic}. Format each as front and back, covering definitions, examples, processes, and common misconceptions.'],
      ['Socratic Tutor', 'Guide learning through questions instead of direct answers.', ['tutor', 'socratic', 'learning'], "Tutor me in {topic}.\n\nStart by asking one diagnostic question about my current understanding, then wait for my answer. Continue one question at a time, adapting to my responses. Use hints and small examples when I struggle. After I explain the idea correctly, ask a transfer question and briefly recap what I demonstrated. Keep each turn focused enough for an interactive chat."],
      ['Onboarding Curriculum', 'Create a multi-day onboarding learning path.', ['onboarding', 'curriculum', 'training'], 'Design a 2-week onboarding curriculum for {role}. Include daily topics, resources, exercises, checkpoints, and manager guidance.']
    ]
  },
  {
    category: 'Creative Writing',
    prefix: 'creative',
    items: [
      ['Story Premise Generator', 'Create original story premises with conflict and stakes.', ['story', 'fiction', 'premise'], 'Generate 10 story premises about {theme}. Include protagonist, desire, obstacle, stakes, and twist for each.'],
      ['Character Profile', 'Develop a rich fictional character profile.', ['character', 'fiction', 'profile'], 'Create a character profile for {character_type}. Include background, goals, fears, contradictions, voice, relationships, and arc.'],
      ['Scene Rewrite', 'Rewrite a scene with a specific tone or style.', ['scene', 'rewrite', 'style'], "Revise this scene in a {tone} tone.\n\n{scene}\n\nPreserve the established events, point of view, tense and character motivations. Improve clarity, pacing, sensory detail and dialogue while keeping the author's voice recognizable. Return the revised scene first, followed by up to five brief notes explaining material changes. Flag continuity questions the input leaves open."],
      ['Dialogue Polisher', 'Make dialogue more natural and character-specific.', ['dialogue', 'fiction', 'editing'], 'Polish this dialogue: {dialogue}. Make each speaker distinct, reduce exposition, add subtext, and keep the scene moving.'],
      ['Worldbuilding Sheet', 'Create a believable fictional world framework.', ['worldbuilding', 'fantasy', 'setting'], 'Create a worldbuilding sheet for {setting}. Include geography, culture, economy, politics, technology or magic, conflicts, and daily life.'],
      ['Plot Beat Outline', 'Structure a story into compelling beats.', ['plot', 'outline', 'fiction'], 'Outline a {genre} story about {premise}. Use clear act structure, turning points, midpoint, climax, and resolution.'],
      ['Poem Draft', 'Write a poem with requested imagery and emotional tone.', ['poetry', 'creative', 'imagery'], 'Write a poem about {subject} in a {style} style. Use vivid imagery, emotional progression, and a memorable final line.'],
      ['Game Quest Writer', 'Design a narrative quest with objectives and choices.', ['game', 'quest', 'narrative'], 'Design a game quest about {premise}. Include quest giver, objective, locations, choices, dialogue snippets, rewards, and failure states.'],
      ['Logline Workshop', 'Create concise loglines for scripts or novels.', ['logline', 'screenwriting', 'pitch'], 'Write 15 loglines for {story_idea}. Make each concise, high-concept, and clear about protagonist, goal, obstacle, and stakes.'],
      ['Editing Pass', 'Improve prose for clarity, rhythm, and emotional impact.', ['editing', 'prose', 'revision'], 'Edit this creative passage: {passage}. Improve clarity, rhythm, sensory detail, voice consistency, and emotional impact.']
    ]
  },
  {
    category: 'Image Generation',
    prefix: 'image',
    items: [
      ['Portrait Photography Prompt', 'Build a detailed portrait prompt with lens, lighting, and mood.', ['portrait', 'photography', 'image'], 'Image prompt: editorial portrait of {subject}, 85mm lens, soft diffused lighting, shallow depth of field, natural skin texture, expressive mood, clean background, photorealistic, high detail.'],
      ['Cinematic Scene Prompt', 'Generate a film-still style scene with mood and composition.', ['cinematic', 'scene', 'image'], 'Image prompt: cinematic still of {scene}, dramatic lighting, anamorphic composition, film grain, rich color grading, atmospheric depth, detailed environment, high resolution.'],
      ['Product Visualization Prompt', 'Create commercial product render prompts.', ['product', 'render', 'image'], "Image prompt for this product\n{product}\n\nCreate a commercial studio photograph with one clear subject, a controlled background, realistic proportions and materials, soft reflections and directional lighting. Choose a camera angle that shows the defining features. Preserve any specified branding, shape and colors. Keep the composition suitable for an ecommerce hero image with deliberate space around the product."],
      ['Abstract Art Prompt', 'Create expressive abstract visual prompts.', ['abstract', 'art', 'image'], 'Image prompt: abstract art composition about {concept}, layered shapes, dynamic contrast, rich texture, balanced composition, gallery-quality digital painting.'],
      ['Architectural Render Prompt', 'Create detailed architectural visualization prompts.', ['architecture', 'render', 'image'], 'Image prompt: photorealistic architectural render of {building}, modern design, golden hour lighting, realistic materials, landscaped context, wide-angle composition, high detail.'],
      ['Anime Illustration Prompt', 'Generate stylized anime illustration prompts.', ['anime', 'illustration', 'image'], 'Image prompt: anime illustration of {character}, dynamic pose, expressive face, detailed line art, vibrant colors, cinematic background, high-resolution digital art.'],
      ['Seamless Pattern Prompt', 'Create tileable texture or pattern prompts.', ['pattern', 'texture', 'image'], 'Image prompt: seamless tileable pattern of {material_or_theme}, top-down view, even lighting, crisp detail, repeatable edges, high-resolution texture.'],
      ['Food Photography Prompt', 'Create appetizing food photography prompts.', ['food', 'photography', 'image'], 'Image prompt: macro food photography of {dish}, natural light, shallow depth of field, appetizing texture, styled plating, vibrant color, commercial quality.'],
      ['Fantasy Landscape Prompt', 'Generate expansive fantasy environment prompts.', ['fantasy', 'landscape', 'image'], 'Image prompt: epic fantasy landscape featuring {location}, dramatic sky, volumetric light, intricate terrain, atmospheric perspective, matte painting style, ultra-wide.'],
      ['Logo Concept Prompt', 'Create clean logo concept prompts.', ['logo', 'brand', 'image'], "Image prompt for a logo concept for this brand\n{brand}\n\nCreate a simple geometric mark with a strong silhouette and balanced spacing. Use a flat, single-color composition on a clean background so the idea remains legible at small sizes. Follow the name, industry, initials and visual constraints supplied in the brand brief. Produce one centered concept with consistent line weights."]
    ]
  },
  {
    category: 'Personal & Career',
    prefix: 'career',
    items: [
      ['Resume Bullet Improver', 'Rewrite resume bullets with impact and metrics.', ['resume', 'career', 'writing'], "Improve these resume bullets for a {role} application.\n\n{bullets}\n\nRewrite each bullet using a clear action, specific work performed and the result supported by the input. Keep each bullet to one or two lines. Preserve factual job titles, dates and tools. Use [metric needed] where a measurable result would help. Return a before-and-after table, then list the facts the applicant should supply to strengthen the final version."],
      ['Cover Letter Draft', 'Create a tailored cover letter for a role and company.', ['cover letter', 'job', 'career'], "Draft a concise cover letter for {role} at {company} using my background and the job description.\n\n{context}\n\nConnect two relevant achievements from the background to the role's requirements, explain the motivation supported by the context, and close with a direct expression of interest. Keep the letter within 300 words. Use placeholders for missing facts. Follow it with a short checklist of details the applicant should verify before sending."],
      ['Interview Prep Coach', 'Prepare likely questions and strong answer outlines.', ['interview', 'career', 'prep'], 'Prepare me for an interview for {role}. Include likely questions, answer frameworks, stories to prepare, questions to ask, and closing strategy.'],
      ['LinkedIn Profile Rewrite', 'Improve headline, about section, and experience copy.', ['linkedin', 'profile', 'career'], 'Rewrite my LinkedIn profile for {goal}. Include headline options, About section, featured skills, and experience positioning.'],
      ['Career Decision Planner', 'Compare options and clarify tradeoffs.', ['career', 'decision', 'planning'], 'Help me decide between these career options: {options}. Compare values fit, growth, compensation, risk, lifestyle, and next experiments.'],
      ['Networking Message', 'Write warm outreach messages for professional networking.', ['networking', 'outreach', 'career'], 'Write 5 networking messages to {person_type}. Keep them concise, specific, respectful, and easy to respond to.'],
      ['Portfolio Case Study', 'Turn a project into a polished portfolio entry.', ['portfolio', 'case study', 'career'], 'Write a portfolio case study for {project}. Include problem, role, process, constraints, solution, results, and reflection.'],
      ['Salary Negotiation Script', 'Create negotiation language and fallback options.', ['salary', 'negotiation', 'career'], 'Create a salary negotiation script for {role_or_offer}. Include opening, evidence, target range, responses to pushback, and fallback asks.'],
      ['Personal Productivity Plan', 'Design a realistic weekly productivity system.', ['productivity', 'planning', 'habits'], 'Create a weekly productivity plan for {goal}. Include priorities, schedule blocks, habits, review cadence, and failure recovery plan.'],
      ['Goal Breakdown Coach', 'Turn a goal into measurable actions and milestones.', ['goals', 'planning', 'career'], 'Break down this goal: {goal}. Include milestones, weekly actions, metrics, obstacles, accountability, and a 30-day starting plan.']
    ]
  }
];

function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export const ALL_PROMPTS = CATEGORY_BLUEPRINTS.flatMap(section =>
  section.items.map(([name, description, tags, prompt], index) => ({
    id: `${section.prefix}-${String(index + 1).padStart(3, '0')}`,
    name,
    description,
    category: section.category,
    tags: [...tags, slugify(section.category)],
    prompt
  }))
);
