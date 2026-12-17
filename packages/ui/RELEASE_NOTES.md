# GrantWell v3.3.10 <!-- when: stateSites -->

**Last Updated:** December 17, 2026

## Highlights

- **Your state's GrantWell**: Massachusetts and Colorado now have their own GrantWell, with state grants alongside federal ones, and GrantWell points you there

## New in this release

- The home page links to GrantWell Massachusetts and GrantWell Colorado
- Choosing Massachusetts or Colorado when you create an account takes you to that state's site to finish
- If your account is in Massachusetts or Colorado, a card and a link in the header take you to your state's site

# GrantWell v3.3.9

**Last Updated:** December 7, 2026

GrantWell now makes it easier to understand a grant and write a stronger application. Chat and the AI writer now read the whole grant, show the passage behind each point, and use the supporting documents you choose. Your applications keep earlier versions you can restore, and your account can use two-step verification. <!-- when: mfa -->
GrantWell now makes it easier to understand a grant and write a stronger application. Chat and the AI writer now read the whole grant, show the passage behind each point, and use the supporting documents you choose. Your applications keep earlier versions you can restore. <!-- when: !mfa -->

## Highlights

- **Answers from the whole grant**: chat answers about the grant and your documents, with the grant's facts and sources beside it, and each point links to the passage it came from
- **My documents**: keep your supporting documents in one place and choose which ones the AI uses in each chat and application
- **Better AI-written applications**: the AI writes only the sections you gave it material for, within the grant's limits, and a new **Review** step shows what to check before you download
- **Version history**: save named versions, compare them, restore earlier text, and put back your own text after the AI rewrites a section
- **AI search in plain words**: describe what you need and find grants that fit, even when they use different words
- **Two-step verification**: protect your account with a code from an authenticator app <!-- when: mfa -->
- **Application outcomes**: record how each application turned out
- **For admins**: search users, a processing queue sorted by deadline, a weekday email when grants are waiting, and application outcomes with a CSV export <!-- when: emailDigest -->
- **For admins**: search users, a processing queue sorted by deadline, and application outcomes with a CSV export <!-- when: !emailDigest -->

## New in this release

### Chat Beside the Grant

- Chat reads the whole grant every time you ask, so it doesn't miss tables, fine print or exceptions, and it answers only about the grant and your supporting documents
- A panel beside the chat has three tabs: **Facts** (the grant's key facts), **Sources** (the passages behind each answer) and **Documents** (choose which supporting documents the AI uses)
- A numbered marker in an answer opens the passage it came from, with the page and a link that opens the grant at that page
- Deadline answers list every date for applying, including pre-applications and letters of intent, and mark the ones that have passed
- Ask what the grant emphasizes or how it is scored, and chat explains how an application could line up with it, each point linked to the grant
- Ask for the whole grant and chat links to its original document
- **Ask next** suggests follow-up questions, and the copy button copies an answer

### Requirements Checked Against the Grant

- The **Requirements** page shows the same numbered markers, so you can check each eligibility rule, document, section and deadline against the grant
- Each requirement is checked against the grant before a grant is published; a grant GrantWell can't confirm waits for an administrator to review it

### My documents

- **My documents** in the menu holds all your supporting documents: upload, download and delete them in one place, and say what kind each one is
- In a chat or an application, open **Supporting documents** and tick the documents the AI should use
- GrantWell checks that a ticked document relates to the grant before the AI uses it; choose **This is related** to ask an administrator to approve one it doesn't recognize

### Write Application

- The AI writer works from the whole grant and the documents you tick, and writes only the sections you gave it material for; any other section stays empty with a note saying what to add
- It keeps to each section's character, word or page limit, and leaves a **[BRACKETED PLACEHOLDER]** where it needs a figure or date from you
- Summary sections such as an abstract are written last, from the sections the AI wrote
- A new **Review** step lists every section with what to check, previews each one with placeholders highlighted, and offers **Download Word** and **Download PDF**
- Word and PDF exports keep your headings, lists, bold and italic text, and tables
- Starting an application for a grant you already have one for asks whether to open that application or start a new one

### Version History

- GrantWell keeps earlier versions of your application as you work
- **Save a version** at any time with an optional label; labelled versions are never removed
- Open **Version history** to see what changed, compare a section with how it reads now, and restore one section or the whole application; your current text is kept first, so you can change your mind
- After the AI rewrites a section that already had text, a note under its title offers **Put back my earlier text**, then **Use the AI text again**, until you edit the section
- If the same application is open in two tabs, GrantWell merges your changes so neither tab overwrites the other

### Search That Understands What You Need

- Describe what you need in plain words, for example "an electric bus for our rural transit district", and AI search finds grants that fit
- Grants in your state come first, and expired grants appear only if you ask for them
- When closed grants also match your search, a note says how many, and **Show closed grants** adds them to the list

### Application Outcomes

- On **My applications**, record each application's **Outcome**: submitted, awarded (with the amount), not awarded, withdrawn or not submitted
- Once a grant's deadline has passed, GrantWell asks after you sign in how your application went

### Two-Step Verification <!-- when: mfa -->

- Add two-step verification from the prompt after you sign in, or any time from **Profile** under **Sign-in & security**
- Once it is on, you enter the 6-digit **Authentication code** from your app each time you sign in

### A Cleaner, Consistent Look

- Buttons, forms, messages, pop-up windows and tabs look and work the same on every page
- Page names are the same everywhere: **My chats**, **My applications**, **My documents**, **Write application** and **Admin dashboard**
- Pages fit a phone, and GrantWell includes the fixes from our partner accessibility review

### More

- **Help & feedback** is available from the main menu on every page
- Your recently viewed grants on Home follow you across devices
- **Profile** is organized into **Account**, **Sign-in & security** and **Notifications**
- In **Profile**, **Tell us who you represent** asks for your applicant type, organization and counties from lists <!-- when: profileForm -->
- Each account can send up to 100 chat messages and generate up to 10 applications a day; administrators are not limited
- **Sign in** and **Create account** include a short security check that keeps automated sign-ups out <!-- when: turnstile -->

## For Administrators

### Users

- **Search users** by any part of their email address or username, and **Invite user** with the role you choose
- **Reset two-step verification** for a user who has lost access to their authenticator app <!-- when: mfa -->
- A **Document reviews** tab lists supporting documents users asked to have approved for a grant
- Deleting a user also deletes their chats, applications and supporting documents

### Application Outcomes

- **Analytics** has an **Application outcomes** section with totals and a table you can filter, and **Export CSV** downloads the outcomes shown
- State admins see their own state only

### Grants and the Processing Queue

- Grants waiting for review are sorted by deadline, with labels for grants due within 7 and 30 days, and **Close all expired** clears reviews for grants whose deadline has passed
- A weekday email at 9:00 ET lists the grants waiting for review <!-- when: emailDigest -->
- A grant waits for review when GrantWell can't confirm one of its requirements, and the queue names each one and why
- A new document for a live grant is checked on its own: users keep the published version until you approve the new one
- More new grants arrive with the right document, including grants that Grants.gov publishes only as a Word file
