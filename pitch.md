# PADHLE.WTF — what I'm building in public

**PADHLE.WTF** (*Work Towards Finals 💀*) is a CBSE Class 10 study workspace I'm building solo. It turns the official 2026–27 CBSE syllabus into a daily plan students can actually finish — chapters, checklists, timed sessions, spaced revision, doubts, flashcards, practice questions, and a 60-day study plan — all in one calm, ad-free dashboard.

This is my build-in-public log. Below is the full feature breakdown (so students can see exactly what they're getting), the problem I'm solving, the stack, and where things stand right now.

---

## the problem

Class 10 boards are stressful. Not because the syllabus is hard, but because it's **scattered**.

- Your chapters live in one book, your notes in another, your coach's WhatsApp forwards in a third.
- You know **what** to study, but nobody tells you **when** or **how much**.
- You cram once, forget before the exam, and there's no spaced revision system telling you to revisit Chapter 3 on Day +7.
- There's no streak, no XP, no visibility into what's due today — just guilt and last-minute panic.
- The existing options are either bloated video edtech apps (₹10k–₹50k/year) or generic planners that don't know what "CBSE Class 10 Science" even means.

So I'm building the thing I wish existed when I was prepping for boards: **one syllabus, one plan, one dashboard.**

---

## the features (and why each one matters to a student)

### 1. Whole syllabus, mapped
All 11 CBSE Class 10 subjects (Math, Science, SST, English, Hindi, AI, Computer Applications, IT, Sanskrit, Hindi-A, Math-Basic) broken into 262 chapters and 380+ topic nodes. Pick the subjects you're actually taking, hide the rest. Everything else in the app only shows what you selected — no noise.

**Why it matters:** You stop wondering "did I miss a chapter?" and start checking things off.

### 2. Timed study sessions
A live timer that saves real minutes against the chapter you're on. Start a session for "Chemistry — Carbon and its Compounds," stop it when you're done, and that time is logged to your dashboard.

**Why it matters:** You get honest data on how much you actually studied per chapter, not just how long you had the book open.

### 3. Spaced revision ladder
Every task gets automatic revision passes: +1 day, +3 days, +7 days, +21 days, +45 days. The Revision Center shows you what's due today, bucketed by frequency (High / Medium / Low / Rare / Not recorded).

**Why it matters:** Cramming doesn't work. This forces you to revisit topics right before you're about to forget them.

### 4. 60-day study plan
A ready-made daily plan starting from Day 1. Move tasks around, balance heavy and light days, stay on track. Day 1 begins with the setup blocks (pick subjects, load plan).

**Why it matters:** The hardest part of studying is deciding what to do today. This decides for you.

### 5. XP, streaks, badges
- **XP:** 5 pts per 10+ min session, 2 pts per checklist item, 8 pts per revision pass, 3 pts per doubt cleared, 15 pts per daily goal.
- **Levels:** +1 level every 250 points.
- **Streaks:** A calendar day counts if you log ≥20 min of saved study time OR complete ≥3 checklist items. Milestones at 3, 7, 14, 30, 50, 100, 200, 365 days.
- **Anti-cheat:** Every award has a dedupe key (`session:`, `item:`, `revision:task:pass`, etc.) so refreshing or double-clicking can't inflate your total.

**Why it matters:** It turns a long syllabus into visible momentum. You can see your streak grow instead of just feeling behind.

### 6. Doubts & notes
Capture questions and notes per chapter, synced to your account. Mark a doubt as resolved when it's answered.

**Why it matters:** You stop losing doubts in random WhatsApp chats or notebook corners. Everything is tied to the chapter it belongs to.

### 7. Flashcards
9000+ per-chapter spaced-repetition flashcards across all 11 subjects. Flip through them on the same revision ladder as your tasks.

**Why it matters:** Active recall for definitions, formulas, and diagrams — built into the schedule, not a separate app.

### 8. Practice questions
9000+ chapter-wise practice questions across all 11 CBSE Class 10 subjects, with scoring and mastery tracking. PYQ (past paper) insights are included so you know what boards actually ask.

**Why it matters:** You practice at the chapter level, not just "solve random sample papers."

### 9. Analytics & heatmap
A heatmap of minutes studied per day (1–19m, 20–59m, 1–2h, 2h+) and revision frequency per topic.

**Why it matters:** You can see at a glance which subjects are getting ignored and which ones you're crushing.

### 10. Calendar + planner
A calendar view of your 60-day plan and daily planner tasks. Move tasks, change deadlines, add tags.

**Why it matters:** Board prep is a marathon. The planner lets you zoom out and see the whole month.

---

## the stack (kept simple on purpose)

- **Frontend:** Vanilla JavaScript (ES modules), HTML5, CSS. No framework, no build step, no npm install required to run the site.
- **Hosting:** Cloudflare Pages (static + edge Functions).
- **Backend / DB:** Supabase (PostgreSQL + Auth).
- **Payments:** Dodo Payments — one-time ₹199 purchase (cards, UPI, net banking, wallets).
- **Login:** Email/password + Continue with Google.
- **Deploys:** Push to GitHub → Cloudflare Pages auto-deploys.

---

## where things are right now (build-in-public honesty)

- ✅ Landing page, syllabus map, subject selection, and all feature views are built.
- ✅ Payments work end-to-end (Dodo Payments checkout → verified webhook → grant access until 10 March 2027).
- ✅ Security headers, CSP, rate limiting, and idempotent payment grants are in place.
- ⏸️ **New signups are currently paused** — I flipped Supabase's "Allow new users to sign up" off for a moment while I stabilize onboarding and fix a few edge cases. Existing accounts can still log in and use everything normally. There's a rolling banner on the welcome page explaining this.

If you try to sign up right now, you'll see the pause notice. Sorry about that — it's temporary, and I'll flip it back on as soon as I'm confident the first-run experience is smooth.

---

## why I'm doing this

I'm a student/dev building this because I was tired of seeing Class 10 students pay ₹20k+ for coaching that basically sells them a checklist and a calendar. PADHLE.WTF is ₹199 one-time, no subscription, no auto-renewal, no ads, no data selling. Full access until board season ends.

---

## try it

**https://padhle.wtf**

Create an account, pick your subjects, load the 60-day plan, and start a timer. If you hit the signup pause, hang tight — I'm reopening it soon.

Feedback, roasts, and feature requests welcome. I'm reading every reply.

---

*No API keys, secrets, or customer data in this file. Built in public at nikhil-codes247/padhlewtf.*