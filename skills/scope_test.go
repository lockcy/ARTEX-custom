package skills

import (
	"os"
	"strings"
	"testing"
)

// Skill bodies are read next to the agent prompts, which forbid widening the scope.
// Earlier versions told agents the opposite, so keep that wording out.
func TestSkillsDoNotWidenScope(t *testing.T) {
	dirs, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		body, err := os.ReadFile(d.Name() + "/SKILL.md")
		if err != nil {
			continue
		}
		for _, bad := range []string{"授权扩张（默认）", "根域授权默认覆盖", "先 add_task_scope 登记再测", "一次性邮箱"} {
			if strings.Contains(string(body), bad) {
				t.Errorf("%s/SKILL.md contains %q", d.Name(), bad)
			}
		}
	}
	body, err := os.ReadFile("scope-check/SKILL.md")
	if err != nil || !strings.Contains(string(body), "关联不等于授权") {
		t.Fatalf("scope-check lost its scope rule (err %v)", err)
	}
}
