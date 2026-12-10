import ideas_writer from "./ideas/writer/rules.mjs";
import ideas_critic from "./ideas/critic/rules.mjs";
import ideas_editor from "./ideas/editor/rules.mjs";
import writing_writer from "./writing/writer/rules.mjs";
import writing_critic from "./writing/critic/rules.mjs";
import writing_editor from "./writing/editor/rules.mjs";
import storyboard_writer from "./storyboard/writer/rules.mjs";
import storyboard_critic from "./storyboard/critic/rules.mjs";
import storyboard_editor from "./storyboard/editor/rules.mjs";
import video_prompts_writer from "./video-prompts/writer/rules.mjs";
import video_prompts_critic from "./video-prompts/critic/rules.mjs";
import video_prompts_editor from "./video-prompts/editor/rules.mjs";

export const editorialRules = {
  "ideas": { writer: ideas_writer, critic: ideas_critic, editor: ideas_editor },
  "writing": { writer: writing_writer, critic: writing_critic, editor: writing_editor },
  "storyboard": { writer: storyboard_writer, critic: storyboard_critic, editor: storyboard_editor },
  "video-prompts": { writer: video_prompts_writer, critic: video_prompts_critic, editor: video_prompts_editor },
};
