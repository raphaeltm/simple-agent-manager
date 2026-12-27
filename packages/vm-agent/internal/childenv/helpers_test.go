package childenv

import (
	"strconv"
	"time"
)

func itoa(n int) string { return strconv.Itoa(n) }

func sleepBriefly() { time.Sleep(10 * time.Millisecond) }
