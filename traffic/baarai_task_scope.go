package traffic

// 本文件抽取自 BaaRai/ARTEX（AGPL-3.0）的 traffic/task_scope.go，只保留移植功能用到的声明。

import (
	"errors"
)

var errTrafficNotInTask = errors.New("traffic record is not available in this task")
