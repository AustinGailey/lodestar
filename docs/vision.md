# Lodestar vision (transcribed planning notes, 2026-09-30)

Source material for Opportunity Buddy intake. Cited in opportunities as `notes/p35`–`notes/p41`.
Colors are meaningful: each module is drawn in the color of the North Star pillar it serves.

## p35: SRE North Star
Hub-and-spoke "North Star" with these pillars:
- **Best Practices / Golden Path** (blue): the core offering generates this.
- **Agility & Accessibility** (yellow): leads to *measurable velocity improvements*.
- **AI Central Governance** (blue).
- **Risks & Opportunities** (green).
- **Security & Stability** (purple): traditional SRE goals.
- **Existing Systems** (red): a "scary" auto-generated artifact that provides context to the core offering deliverable.

**Automation Engine:** Skills → *Capability Catalog*; Company Data → *Opportunity Matrix*;
Engineers' improvement ideas feed in; both sit on a *Pattern Builder* that feeds the *Automation Engine*.

## p36: Flow
**Revised 2026-10-03 by the human (Austin), in chat:** *"Discovery -> Opp Matrix -> (Parallel
lanes for Skill Builder, Automation Builder) -> The Oracle"*

```
                                             ┌─▶ Skill Builder (yellow) ──────┐
                                             │          │ skills              │
Discovery Tool (red) ─▶ Opportunity Matrix ──┤          ▼                     ├─▶ The Oracle
                        (green)              └─▶ Automation Builder (blue) ───┘    (purple)
```

Discovery Tool (*your data in; docs, SOPs, opportunities out*) feeds the Opportunity Matrix.
The Matrix feeds two parallel lanes, Skill Builder (*capabilities, tech stack integrations*)
and Automation Builder, and both feed the Oracle.

**Skill Builder feeds Automation Builder** (the human, 2026-10-03): *"Skills are needed to build
automations because automations are combinations of skills.  skills are essentially integrations
and logic to complete certain actions."*

*Superseded (original 2026-09-30 notes):* Discovery Tool → Skill Builder → Opportunity Matrix →
Automation Builder → Automation Platform, a single chain. Discovery also fed the Opportunity
Matrix directly; Skill Builder also fed the Automation Builder directly.

## p37: Discovery Tool (Existing Systems)
**Discovery Buddy:** finds what tools you need access to, sets up data feeds, builds Source of Truth docs.
Tool flow:
- Initial request: user creds (similar to a new employee), company network connection, as many
  resource links as possible (codebase, infrastructure, company docs).
- Discovery pass: maps all available info to the SoT scaffold.

## p38: Skill Builder (Agility & Accessibility)
**Skill Buddy:** works with you to build new platform integrations; aligns to security best
practices and source of truth; registers to the skill catalog.

## p39: Opportunity Matrix (Risks & Opportunities)
**Opportunity Buddy:** looks at available metadata; digs deeper as needed; identifies toil,
risks, feasibility; plans the path for highest-value work.
- Checks SoT for new data; triggers new data to the opportunity matrix:
  new data feed / tool access requests; skill opportunities; automation opportunities;
  update effort & dependencies project map.
- Offers calculated objectives to select for PIs, across the dev cycle and business functions,
  *wherever toil exists*. Scrum style: sprints, burndown.

## p40: Automation Builder (Best Practices / Golden Path)
**Builder Buddy:** looks at the opportunity matrix; defines triggers and assembles automation;
assembles automations (skill combos); tests against security requirements.

## p41: Automation Platform (Security & Stability)
**Revised 2026-10-03 by the human (Austin), in chat:** *"The Oracle can be set aside for now.  It
will eventually be the monitor agent on the system which would review the live infrastructure and
data and provide insights into improvements, gaps etc of the system."*

The Oracle is set aside for now. The revision doesn't say what now receives triggers and runs
automations (the Automation Platform role in the original note).

**Added 2026-10-04 by the human, in chat** (docs/decisions/0005): *"automation builder hands off
the automation to the automation engine which the oracle lives on.  the automation builder is not
acting on any systems yet (except for testing purposes)"*

*Superseded (original 2026-09-30 notes):* **The Oracle:** receives triggers and runs automations;
reports to Discovery Tool and Skill Builder.
