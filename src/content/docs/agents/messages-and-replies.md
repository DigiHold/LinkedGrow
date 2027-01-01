---
title: "Messages and Replies"
description: "What the agent writes, how the conversation continues, and when it hands the lead to you."
category: "agents"
order: 4
---

An invitation on its own achieves nothing at all. The conversation is where the work happens, and it starts the moment somebody accepts your invitation.

## The first message

The agent writes to each person individually, from their profile and from what you sell, in the voice you set up. It is short, it does not open with a pitch, and it does not read like a template because it is not one.

Nothing is sent to anybody who scored badly. Contacting everybody is what makes an account look automated and a founder look desperate.

## The follow-ups

If somebody does not answer, the agent follows up a small number of times over the following weeks, then stops for good. There is a hard cap per person, and once it is reached that person is never written to again by any of your agents.

## When somebody replies

Every reply lands on the **Replies** page. The agent reads it and decides what kind of reply it is before doing anything else.

- **Ordinary replies it answers itself.** A question about what the product does, a "not right now", a polite brush-off. The agent handles these in your voice and keeps the conversation alive.
- **Replies that matter come to you.** Somebody asking for a demo, a call, pricing, saying yes to what the agent offered, or clearly ready to talk. The agent stops there and hands over, because that conversation is worth a human.

The Replies page shows which threads the agent is still handling and which are waiting for you, so nothing sits unanswered by accident.

An agent set to **Start conversations** never proposes a call, a demo or a meeting. The only thing it offers is to try what you sell, or something you can send in 2 minutes. If nobody answers that offer, the agent writes nothing more, and the lead is not marked as waiting for you.

## Checking which replies led to business

Mark a conversation **Booked a call**, **Became a client** or **Not a fit** in Replies, or ask an assistant connected through the [MCP server](/docs/integrations/mcp-server) to mark it. Open the agent's **Leads** tab and choose **Export CSV**. The **Step** column can still say `replied` for all 3 people. **Outcome** shows your latest choice as `meeting`, `customer` or `not_a_fit`. **Outcome recorded on** gives the UTC date you marked it. Both columns stay blank until you choose an outcome.

Choose **Export outcome history** for a separate CSV with one row per outcome change, newest first, up to the latest 5,000. A lead marked **Booked a call** and later **Became a client** appears on 2 rows. Picking the outcome a lead already has adds nothing. **Recorded at (UTC)** is when someone marked the outcome, not when the call or the sale took place. **Profile** and **Signal link** show each lead's current values. Leads marked before the history existed start from their latest outcome only, because earlier choices were not kept.

## Taking over yourself

Any conversation can be taken over with the **Take over** button. You are asked to confirm, then the agent stops writing to that person entirely and the thread is yours. This is not reversible for that lead, which is why there is a confirmation step.

## What it will not do

- It will not argue with somebody who says no
- It will not keep messaging after the cap, whatever happens
- It will not pretend to be a human if asked directly whether it is one
