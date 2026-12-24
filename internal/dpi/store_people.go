package dpi

import (
	"database/sql"
	"strings"
	"time"
)

// 人员 / 部门的写操作（读走 LoadPeople 快照）。所有操作按 scene 隔离：
// home = 家庭成员，enterprise = 企业员工，两套名单互不干扰。

func normScene(s string) string {
	if s == "enterprise" {
		return "enterprise"
	}
	return "home"
}

func (s *Store) AddDept(scene, name, kind string) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO departments(scene, name, kind) VALUES(?,?,?)`, normScene(scene), name, normDeptKind(kind))
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) RenameDept(scene string, id int64, name, kind string) error {
	_, err := s.db.Exec(`UPDATE departments SET name = ?, kind = ? WHERE id = ? AND scene = ?`, name, normDeptKind(kind), id, normScene(scene))
	return err
}

func (s *Store) DeleteDept(scene string, id int64) error {
	_, err := s.db.Exec(`DELETE FROM departments WHERE id = ? AND scene = ?`, id, normScene(scene))
	return err
}

func (s *Store) CountPeopleInDept(scene string, id int64) (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM people WHERE dept_id = ? AND scene = ?`, id, normScene(scene)).Scan(&n)
	return n, err
}

func (s *Store) DeptExists(scene string, id int64) (bool, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM departments WHERE id = ? AND scene = ?`, id, normScene(scene)).Scan(&n)
	return n > 0, err
}

func (s *Store) GetPerson(scene string, id int64) (Person, bool, error) {
	var p Person
	err := s.db.QueryRow(`SELECT id, scene, name, COALESCE(dept_id,0), COALESCE(note,''), COALESCE(created,0)
		FROM people WHERE id = ? AND scene = ?`, id, normScene(scene)).Scan(&p.ID, &p.Scene, &p.Name, &p.DeptID, &p.Note, &p.Created)
	if err == sql.ErrNoRows {
		return p, false, nil
	}
	return p, err == nil, err
}

func (s *Store) AddPerson(scene, name string, deptID int64, note string) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO people(scene, name, dept_id, note, created) VALUES(?,?,?,?,?)`,
		normScene(scene), name, deptID, nullIfBlank(note), time.Now().Unix())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) UpdatePerson(scene string, id int64, name string, deptID int64, note string) error {
	_, err := s.db.Exec(`UPDATE people SET name = ?, dept_id = ?, note = ? WHERE id = ? AND scene = ?`,
		name, deptID, nullIfBlank(note), id, normScene(scene))
	return err
}

func (s *Store) DeletePerson(scene string, id int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM person_devices WHERE person_id = ? AND scene = ?`, id, normScene(scene)); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM people WHERE id = ? AND scene = ?`, id, normScene(scene)); err != nil {
		return err
	}
	return tx.Commit()
}

// SetPersonDevices 整体替换一个人在其场景内绑定的设备（同场景其他人原来占用的设备会转过来）
func (s *Store) SetPersonDevices(scene string, pid int64, hosts []string) error {
	sc := normScene(scene)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM person_devices WHERE person_id = ? AND scene = ?`, pid, sc); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, h := range hosts {
		h = strings.TrimSpace(h)
		if h == "" || seen[h] {
			continue
		}
		seen[h] = true
		if _, err := tx.Exec(`INSERT INTO person_devices(scene, host, person_id) VALUES(?,?,?)
			ON CONFLICT(scene, host) DO UPDATE SET person_id = excluded.person_id`, sc, h, pid); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// BindDevice 设置一台设备在其场景内属于谁；pid 为 nil 表示解除归属
func (s *Store) BindDevice(scene, host string, pid *int64) error {
	sc := normScene(scene)
	if pid == nil {
		_, err := s.db.Exec(`DELETE FROM person_devices WHERE host = ? AND scene = ?`, host, sc)
		return err
	}
	_, err := s.db.Exec(`INSERT INTO person_devices(scene, host, person_id) VALUES(?,?,?)
		ON CONFLICT(scene, host) DO UPDATE SET person_id = excluded.person_id`, sc, host, *pid)
	return err
}

func (s *Store) PersonNameDup(scene string, deptID int64, name string, exclude int64) (bool, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM people WHERE scene = ? AND dept_id = ? AND name = ? AND id <> ?`,
		normScene(scene), deptID, name, exclude).Scan(&n)
	return n > 0, err
}

func nullIfBlank(s string) interface{} {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}
